#!/usr/bin/env node
/**
 * arch-budget-guard — 产品源码体量棘轮（契约 344「一条约定 = 一个可执行门禁」/ 契约 205）。
 *
 * 为什么要有它：`src/` 与 `mobile/src/` 里已经长出一批「单文件什么都干」的巨物
 * （最大 666KB / 2210 分支）。没有棘轮时，拆分是良心活 —— 谁都可以再往里塞 50 行，
 * 谁也不会被拦。本门禁把「文件体量」变成只减不增的预算：存量进基线（grandfathered），
 * 新文件一越线就红，老文件只能下调、不能上涨。
 *
 * 指标（metricVersion = ts-ast-cf-bytes-v1，解析器版本 = ts.version）：
 *   branches   TypeScript AST 上的控制流/短路节点数：
 *              IfStatement、ConditionalExpression、SwitchStatement、CaseClause、
 *              For/ForIn/ForOf/While/Do、CatchClause，外加 operatorToken 为
 *              `&&` / `||` / `??` 的 BinaryExpression。
 *              **不计**逻辑赋值（&&= / ||= / ??=）与可选链 —— 它们是语法糖，
 *              与真正的分支陡增不是一回事（如实声明为盲区，见下）。
 *   statements ts.isStatement(node) 为真的节点数。刻意包含 interface / type /
 *              enum / import / declare 等声明语句：这是「文件有多长」的文档化代理
 *              口径，不是纯运行时复杂度。`ts.isStatement(Block)` 的判定与父节点有关
 *              （函数体 / try 体的 Block 不计，if/loop 的 Block 计入），因此
 *              createSourceFile 必须 setParentNodes = true；否则函数体 / try 体的
 *              Block 会被误计为语句，计数偏大（口径漂移）。
 *   bytes      文件原始 UTF-8 字节数（含注释、空白）。200KB 这一层专门兜住
 *              src/shared/types.ts 这种「分支极少、体积巨大」的类型 god-file。
 *   functions  ts.isFunctionLike 数量：**只报告，永不作门禁**。
 *
 * 扫描面（product source，不是 repo-wide）：
 *   <root>/src/**\/*.{ts,tsx,mts,cts} + <root>/mobile/src/**\/*.{ts,tsx,mts,cts}
 *   排除文件名含 `.test.` / `.spec.`、`.d.ts` / `.d.mts` / `.d.cts`、任意深度的
 *   `__fixtures__/` 与 `fixtures/`、`node_modules|dist|out|.git`。
 *   symlink 一律跳过（计入 skipped.symlinks）。键一律 POSIX 仓库相对路径。
 *   **显式盲区**：scripts/ 不在扫描面（scripts/check-reuse.mjs 实测 1531 分支，
 *   但脚本不是产品运行时源码，且已有各自的体量纪律）；.js/.jsx 当前宇宙为 0
 *   （tsconfig 未开 allowJs），本版不纳入；.mts/.cts 已纳入（避免把巨物改名即
 *   躲开门禁）；不做 per-function 预算与认知复杂度。
 *
 * 为什么是 400 / 2000 / 200000（实测依据，2026-10-21，HEAD 9c71ab70）：
 *   756 个产品文件、15,164,999 字节、51,295 分支、116,455 语句，其中 25 个越界
 *   （3.3%）。200KB 只比控制流集合多出 src/shared/types.ts 一条，正好补上
 *   「名为 size 棘轮却看不见共享类型 god-file」的洞，不引入新一类大面积债。
 *   RaceOrchestrator.ts 412 分支、changeTracker.ts 1997 语句、DshAdapter.ts
 *   200,506 字节都在边缘 —— 棘轮刻意收紧，给下一次拆分留出可见的余量。
 *
 * 棘轮（历史账本）：
 *   history 是唯一权威，grandfathered 只是它的投影。每条 seed / lower / accept /
 *   prune 都带日期与理由；加载时按路径重放 history（from 必须等于上一条 to），
 *   重放结果必须与 grandfathered 逐条逐指标完全相等，否则 fail-closed。这样
 *   「手改基线数字而不追加记录」在代码上就是红的（契约 205④；同 ui-guard 先例）。
 *   policy 同理：initialPolicy 是 seed 时的初始锚点，policyHistory 每行 from 必须
 *   接上一条 to（首行接 initialPolicy），末行 to（无行时为 initialPolicy）必须等于
 *   policy —— 「同步手改阈值与基线 policy 却不追加记录」在加载侧直接红。
 *
 * 命令：
 *   node scripts/arch-budget-guard.mjs                 默认门禁（exit 0 通过 / 1 失败）
 *   node scripts/arch-budget-guard.mjs --report        只读清单（REPORT ONLY，不作门禁）
 *   node scripts/arch-budget-guard.mjs --json          机器可读输出（诊断走 stderr）
 *   node scripts/arch-budget-guard.mjs --update-baseline [--reason <理由>]
 *       下调 / 剪除自动追加 lower / prune；任何上涨或新增越界必须
 *       `--accept-regression <path> --reason <理由>` 显式接受，否则整次拒绝、零写入。
 *   node scripts/arch-budget-guard.mjs --accept-policy-change --reason <理由>
 *       仅当代码 policy 常量（含 metricVersion / parserVersion）与基线不一致时使用。
 *   node scripts/arch-budget-guard.mjs --selftest      封闭夹具自检（A–Z 正/反例）
 *
 * 退出码：0 通过 / no-op，1 门禁 / IO / 基线 / 拒绝失败，2 用法或未知参数。
 *
 * 零新增依赖（复用 devDependency typescript 5.7.2）；只用 Node stdlib
 * （node:fs / node:path / node:url / node:os / node:child_process）。
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const PKG_ROOT = join(import.meta.dirname, '..');
const DEFAULT_BASELINE = join(PKG_ROOT, 'scripts', 'arch-budget-baseline.json');
const METRIC_VERSION = 'ts-ast-cf-bytes-v1';
const METRICS = Object.freeze(['branches', 'statements', 'bytes']);
/** 普通对象上的原型链键：赋值会改原型而不是建自有键（见 isValidBaselineKey）。 */
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const LIMIT_KEY = Object.freeze({ branches: 'maxBranches', statements: 'maxStatements', bytes: 'maxBytes' });
const EXCLUDED_DIRS = new Set(['node_modules', 'dist', 'out', '.git', '__fixtures__', 'fixtures']);
const FIXTURE_DIRS = new Set(['__fixtures__', 'fixtures']);

/** history / policyHistory 行 reason 的硬上限（parseBaseline 读取时也按此校验）。 */
export const MAX_REASON = 500;

/** 代码侧 policy：改这里必须走 --accept-policy-change + --reason（写 policyHistory）。 */
export const POLICY = Object.freeze({
  maxBranches: 400,
  maxStatements: 2000,
  maxBytes: 200000,
  metricVersion: METRIC_VERSION,
  parserVersion: ts.version,
});

const USAGE = `用法：node scripts/arch-budget-guard.mjs [选项]

默认：加载基线（重放 history 并校验投影等值）→ 扫描 product source → 判定 → 退出码 0/1。
  --report                       只读清单；首行固定打印 REPORT ONLY — 不作为门禁；除 IO/基线错误外 exit 0
  --json                         stdout 仅输出机器可读 JSON（诊断走 stderr）；退出码仍为 0/1/2
  --update-baseline              按当前扫描生成下一版；下调/剪除自动追加历史行
  --accept-regression <path>     可重复；必须与 --update-baseline 同用；接受上涨/新增越界
  --accept-policy-change         仅在代码 policy 与基线不一致时使用；必须带 --reason
  --reason <text>                拒绝类写入的理由（seed / accept / policy 变更；<=${MAX_REASON} 字符）
  --root <dir>                   扫描 <dir>/src 与 <dir>/mobile/src（默认仓库根；供自检与冻结树复核）
  --baseline <file>              基线路径（默认 scripts/arch-budget-baseline.json）
  --selftest                     运行封闭夹具自检
  --help                         打印本帮助并 exit 0
  --                             裸 -- 被接受并忽略（不改变后续选项解析；本工具没有位置参数）

扫描面：src/**/*.{ts,tsx,mts,cts} + mobile/src/**/*.{ts,tsx,mts,cts}；排除 *.test.* / *.spec.* / *.d.ts / *.d.mts / *.d.cts /
        __fixtures__/ / fixtures/ / node_modules|dist|out|.git；symlink 跳过。
指标：branches / statements / bytes（functions 只报告）。上限：${POLICY.maxBranches} / ${POLICY.maxStatements} / ${POLICY.maxBytes}。
盲区：per-file 代理；scripts/ 与 .js/.jsx 不在宇宙；注释/字符串不产生分支；逻辑赋值与可选链不计。
退出码：0 通过/no-op，1 门禁/IO/基线/拒绝，2 用法。`;

// ------------------------------------------------------------------ utilities

export function normalizePath(p) {
  let s = String(p ?? '').replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  return s;
}

/** 基线键必须是规范化 POSIX 仓库相对路径（src/ 或 mobile/src/ 下，无 '..'、反斜杠、
 *  重复斜杠、`.` 段与尾随斜杠）。 */
export function isValidBaselineKey(p) {
  if (typeof p !== 'string' || !p.trim()) return false;
  if (p.includes('\\')) return false;
  if (/^[A-Za-z]:\//.test(p)) return false;
  if (p.startsWith('/')) return false;
  if (p.endsWith('/')) return false;
  if (p.split('/').includes('..')) return false;
  // 只允许扫描宇宙内的两个根：这样 hasOwnProperty / toString 这类 Object.prototype
  // 名字不可能成为基线键（投影用普通对象，`in` 会误判它们「存在」）。
  if (!(p.startsWith('src/') || p.startsWith('mobile/src/'))) return false;
  // 只有整键等于 __proto__ 才会触发对象 setter；嵌套段（src/prototype/x.ts）作为
  // 完整属性键是安全的，且是合法产品路径（不得误杀）。
  if (PROTOTYPE_KEYS.has(p)) return false;
  if (posix.normalize(p) !== p) return false;
  if (normalizePath(p) !== p) return false;
  return true;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

/**
 * 真实日历日期（YYYY-MM-DD）。只做正则会放过 2026-99-99 —— 账本里的日期是审计
 * 线索，必须能往返（Date 解析后再格式化逐字相等）。
 */
export function isValidDate(value) {
  const s = String(value ?? '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function normalizeText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function isInt(n) {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0;
}

function metricsShape(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v) && METRICS.every((m) => isInt(v[m]));
}

export function metricsOf(e) {
  return { branches: e.branches, statements: e.statements, bytes: e.bytes };
}

function zeroMetrics() {
  return { branches: 0, statements: 0, bytes: 0 };
}

function sameMetrics(a, b) {
  return METRICS.every((m) => a[m] === b[m]);
}

function lteMetrics(a, b) {
  return METRICS.every((m) => a[m] <= b[m]);
}

function anyStrictlyLess(a, b) {
  return METRICS.some((m) => a[m] < b[m]);
}

function anyStrictlyGreater(a, b) {
  return METRICS.some((m) => a[m] > b[m]);
}

export function samePolicy(a, b) {
  return (
    a?.maxBranches === b?.maxBranches &&
    a?.maxStatements === b?.maxStatements &&
    a?.maxBytes === b?.maxBytes &&
    a?.metricVersion === b?.metricVersion &&
    a?.parserVersion === b?.parserVersion
  );
}

export function policyOf(p) {
  return {
    maxBranches: p.maxBranches,
    maxStatements: p.maxStatements,
    maxBytes: p.maxBytes,
    metricVersion: p.metricVersion,
    parserVersion: p.parserVersion,
  };
}

function policyShape(p) {
  return (
    !!p &&
    typeof p === 'object' &&
    !Array.isArray(p) &&
    isInt(p.maxBranches) &&
    isInt(p.maxStatements) &&
    isInt(p.maxBytes) &&
    typeof p.metricVersion === 'string' &&
    p.metricVersion.trim() !== '' &&
    typeof p.parserVersion === 'string' &&
    p.parserVersion.trim() !== ''
  );
}

function policyDump(p) {
  return `maxBranches=${p?.maxBranches} maxStatements=${p?.maxStatements} maxBytes=${p?.maxBytes} metricVersion=${p?.metricVersion} parserVersion=${p?.parserVersion}`;
}

// ------------------------------------------------------------ AST extraction

const PURE_DECODER_PATH_RE =
  /^src\/main\/engine\/(?:[^/]+\/)*(?:[A-Za-z0-9]+(?:Wire|Frame)Decoder|[A-Za-z0-9]+Codec)\.ts$/;

const FORBIDDEN_DECODER_MODULES = new Set([
  'fs',
  'node:fs',
  'fs/promises',
  'node:fs/promises',
  'child_process',
  'node:child_process',
  'net',
  'node:net',
  'http',
  'node:http',
  'https',
  'node:https',
  'dgram',
  'node:dgram',
  'os',
  'node:os',
  'electron',
  'ws',
  'undici',
  'worker_threads',
  'node:worker_threads',
]);

const FORBIDDEN_DECODER_IMPORT_RE =
  /(?:^|\/)(?:SessionManager|ipc|remote|providers|logger)(?:\/|$|\.)|(?:Process|Transport|Host|Store|Registry|Controller)(?:\.[A-Za-z]+)?$/;

const FORBIDDEN_TIMER_CALLS = new Set(['setTimeout', 'setInterval', 'setImmediate']);

function isTypeOnlyImportDecl(node) {
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (!clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
    return clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every((el) => el.isTypeOnly);
  }
  return false;
}

function isTypeOnlyExportDecl(node) {
  if (node.isTypeOnly) return true;
  if (node.exportClause && ts.isNamedExports(node.exportClause)) {
    return node.exportClause.elements.length > 0 && node.exportClause.elements.every((el) => el.isTypeOnly);
  }
  return false;
}

function inspectPureDecoderAst(sf, relPath) {
  if (!PURE_DECODER_PATH_RE.test(relPath)) return { eligible: false };
  if ((sf.parseDiagnostics ?? []).length > 0) {
    return { eligible: false, rejection: '存在语法诊断（parseDiagnostics > 0）' };
  }
  for (const st of sf.statements) {
    if (ts.isVariableStatement(st) && (st.declarationList.flags & ts.NodeFlags.Const) === 0) {
      return { eligible: false, rejection: '禁止顶层可变绑定（let/var）' };
    }
  }
  let rejection;
  const checkSpecifier = (spec) => {
    if (rejection || typeof spec !== 'string') return;
    if (FORBIDDEN_DECODER_MODULES.has(spec) || FORBIDDEN_DECODER_IMPORT_RE.test(spec)) {
      rejection = `禁止导入运行时/副作用依赖 ${JSON.stringify(spec)}`;
    }
  };
  const walk = (node) => {
    if (rejection) return;
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!isTypeOnlyImportDecl(node)) checkSpecifier(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      if (!isTypeOnlyExportDecl(node)) checkSpecifier(node.moduleSpecifier.text);
    } else if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      rejection = '纯解码器禁止声明 class';
      return;
    } else if (ts.isAwaitExpression(node)) {
      rejection = '纯解码器禁止使用 await';
      return;
    } else if (
      ts.isFunctionLike(node) &&
      ts.canHaveModifiers(node) &&
      ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)
    ) {
      rejection = '纯解码器禁止 async 函数';
      return;
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        rejection = '纯解码器禁止动态 import()';
        return;
      }
      if (ts.isIdentifier(node.expression)) {
        const name = node.expression.text;
        if (name === 'require') {
          rejection = '纯解码器禁止 require()';
          return;
        }
        if (FORBIDDEN_TIMER_CALLS.has(name)) {
          rejection = `纯解码器禁止定时器调用 ${name}`;
          return;
        }
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return rejection ? { eligible: false, rejection } : { eligible: true };
}

/**
 * 统计一段源码的体量指标。parseDiagnostics 非空时计数不可信 —— 调用方必须
 * fail-closed（扫描器会把它变成 parse-error 违规），绝不能当绿。
 */
export function analyzeSource(text, fileName = 'fixture.ts') {
  const scriptKind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  // setParentNodes = true：ts.isStatement(Block) 的判定依赖父节点 —— 没有父节点时
  // 函数体 / try 体的 Block 会被误计成语句（实测 `function f(){ x; }` 为 3 而非 2），
  // 计数偏大。去掉它不会「静默少计」，而是让口径漂移；故必须保持 true。
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKind);
  let branches = 0;
  let statements = 0;
  let functions = 0;
  const visit = (node) => {
    if (
      ts.isIfStatement(node) ||
      ts.isConditionalExpression(node) ||
      ts.isSwitchStatement(node) ||
      ts.isCaseClause(node) ||
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node) ||
      ts.isWhileStatement(node) ||
      ts.isDoStatement(node) ||
      ts.isCatchClause(node)
    ) {
      branches += 1;
    } else if (ts.isBinaryExpression(node)) {
      const k = node.operatorToken.kind;
      if (
        k === ts.SyntaxKind.AmpersandAmpersandToken ||
        k === ts.SyntaxKind.BarBarToken ||
        k === ts.SyntaxKind.QuestionQuestionToken
      ) {
        branches += 1;
      }
    }
    if (ts.isStatement(node)) statements += 1;
    if (ts.isFunctionLike(node)) functions += 1;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  const relPath = normalizePath(fileName);
  const decoderCheck = inspectPureDecoderAst(sf, relPath);
  return {
    path: relPath,
    branches,
    statements,
    functions,
    bytes: Buffer.byteLength(text, 'utf8'),
    parseDiagnostics: (sf.parseDiagnostics ?? []).length,
    pureDecoder: decoderCheck.eligible,
    ...(decoderCheck.rejection ? { pureDecoderRejection: decoderCheck.rejection } : {}),
  };
}

export function inPolicy(m, policy = POLICY) {
  return overMetrics(m, policy).length === 0;
}

function overMetrics(m, policy = POLICY) {
  return METRICS.filter((key) => !(key === 'branches' && m.pureDecoder) && m[key] > policy[LIMIT_KEY[key]]);
}

// ------------------------------------------------------------------- scanning

function isDirectory(path) {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function countFixtureCandidates(dir, skipped, readErrors) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    readErrors.push(`${normalizePath(dir)}（${err.code || err.message}）`);
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      skipped.symlinks += 1;
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'out' || entry.name === '.git') continue;
      countFixtureCandidates(full, skipped, readErrors);
      continue;
    }
    if (/\.(ts|tsx|mts|cts)$/.test(entry.name)) skipped.fixtures += 1;
  }
}

/**
 * 扫描 <root>/src 与 <root>/mobile/src。两个根必须都存在（缺一个就是配置漂移，
 * 静默少扫半个应用是最危险的假绿）。readFile 可注入，供自检模拟 EACCES。
 */
export function scanRoot({ root = PKG_ROOT, readFile = readFileSync } = {}) {
  const scanRoots = [normalizePath(join(root, 'src')), normalizePath(join(root, 'mobile', 'src'))];
  const missing = scanRoots.filter((p) => !isDirectory(p));
  if (missing.length) {
    throw new Error(`扫描根缺失：${missing.join('、')}（product source 需要 src 与 mobile/src 同时存在）`);
  }

  const skipped = { tests: 0, specs: 0, declarations: 0, fixtures: 0, symlinks: 0 };
  const readErrors = [];
  const entries = [];
  const parseErrors = [];
  /** 每个扫描根实际纳入宇宙的产品文件数（entries + parseErrors）。 */
  const rootCounts = Object.fromEntries(scanRoots.map((p) => [p, 0]));

  const walk = (dirAbs, rootKey) => {
    let dirents;
    try {
      dirents = readdirSync(dirAbs, { withFileTypes: true });
    } catch (err) {
      throw new Error(`读取目录失败 ${normalizePath(dirAbs)}：${err.code || err.message}`);
    }
    for (const entry of dirents.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) {
        skipped.symlinks += 1;
        continue;
      }
      const full = join(dirAbs, entry.name);
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(entry.name)) {
          if (FIXTURE_DIRS.has(entry.name)) countFixtureCandidates(full, skipped, readErrors);
          continue;
        }
        walk(full, rootKey);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!/\.(ts|tsx|mts|cts)$/.test(entry.name)) continue;
      if (/\.d\.(ts|mts|cts)$/.test(entry.name)) {
        skipped.declarations += 1;
        continue;
      }
      if (entry.name.includes('.test.')) {
        skipped.tests += 1;
        continue;
      }
      if (entry.name.includes('.spec.')) {
        skipped.specs += 1;
        continue;
      }

      const rel = normalizePath(relative(root, full));
      rootCounts[rootKey] += 1;

      let text;
      try {
        text = readFile(full, 'utf8');
      } catch (err) {
        throw new Error(`读取文件失败 ${rel}：${err.code || err.message}`);
      }
      const metrics = analyzeSource(text, rel);
      if (metrics.parseDiagnostics > 0) {
        parseErrors.push({ path: rel, count: metrics.parseDiagnostics });
        continue;
      }
      entries.push({
        path: rel,
        ...metricsOf(metrics),
        functions: metrics.functions,
        pureDecoder: metrics.pureDecoder,
        ...(metrics.pureDecoderRejection ? { pureDecoderRejection: metrics.pureDecoderRejection } : {}),
      });
    }
  };

  for (const rootAbs of scanRoots) walk(rootAbs, rootAbs);
  if (readErrors.length) throw new Error(`读取目录失败：${readErrors.join('、')}`);

  // 唯一性判据走生产路径（与单测共用同一实现），并把 parse-error 路径一并纳入。
  assertUniquePaths([...entries, ...parseErrors]);
  entries.sort((a, b) => a.path.localeCompare(b.path));
  parseErrors.sort((a, b) => a.path.localeCompare(b.path));
  return {
    root,
    roots: scanRoots,
    rootCounts,
    entries,
    scanned: entries.length + parseErrors.length,
    skipped,
    parseErrors,
  };
}

export function assertUniquePaths(entries) {
  const seen = new Set();
  for (const e of entries) {
    if (seen.has(e.path)) throw new Error(`扫描结果出现重复路径：${e.path}`);
    seen.add(e.path);
  }
  return true;
}

// ----------------------------------------------------------------- evaluation

function sortViolations(list) {
  return list.slice().sort((a, b) => {
    const p = a.path.localeCompare(b.path);
    if (p !== 0) return p;
    return METRICS.indexOf(a.metric) - METRICS.indexOf(b.metric);
  });
}

/**
 * 纯函数判定。
 * - 基线内路径：三项逐指标比较（不以「仍越界」为前提）；任一上涨即违规。
 *   三项均不涨且至少一项下降 → 可收紧告警；已落入政策 → 剪除候选告警。
 * - 基线外越界：每个超限指标一条新增越界违规。
 * - 基线路径消失：失效告警（不失败）。
 * - parseDiagnostics：解析失败是违规（坏解析会少计，绝不能当绿）。
 */
export function evaluate(entries, grandfathered, policy = POLICY, parseErrors = []) {
  const violations = [];
  const warnings = [];
  const counts = { newOverPolicy: 0, grandfatheredGrowth: 0, stale: 0, tightenable: 0 };
  const newPaths = new Set();
  const growthPaths = new Set();
  const tightPaths = new Set();
  const scanned = new Set(entries.map((e) => e.path));
  // 解析失败的文件仍在磁盘上：它不是「失效基线」，只报 parse-error，不得再叠加 stale。
  for (const pe of parseErrors) scanned.add(pe.path);

  for (const e of [...entries].sort((a, b) => a.path.localeCompare(b.path))) {
    const base = Object.hasOwn(grandfathered, e.path) ? grandfathered[e.path] : undefined;
    if (base) {
      const growth = METRICS.filter((m) => e[m] > base[m]);
      const drop = METRICS.some((m) => e[m] < base[m]);
      if (growth.length) {
        growthPaths.add(e.path);
        for (const m of growth) {
          violations.push({
            path: e.path,
            kind: 'grandfathered-growth',
            metric: m,
            current: e[m],
            baseline: base[m],
            limit: policy[LIMIT_KEY[m]],
            message: `${e.path}: ${m} ${e[m]} > baseline ${base[m]}（棘轮只减不增）`,
          });
        }
      }
      if (drop) {
        tightPaths.add(e.path);
        const dropped = METRICS.filter((m) => e[m] < base[m]);
        const pruneCandidate = inPolicy(e, policy) && growth.length === 0;
        warnings.push({
          path: e.path,
          kind: 'tightenable',
          pruneCandidate,
          message: pruneCandidate
            ? `${e.path}: 三项均不高于基线且已落入政策上限（--update-baseline 将剪除）`
            : `${e.path}: ${dropped.map((m) => `${m} ${e[m]} < baseline ${base[m]}`).join('、')}（可收紧，--update-baseline）`,
        });
      } else if (growth.length === 0 && inPolicy(e, policy)) {
        // 三项都等于基线、且已经不算超标：祖父条目已无存在必要，列入剪除候选。
        tightPaths.add(e.path);
        warnings.push({
          path: e.path,
          kind: 'tightenable',
          pruneCandidate: true,
          message: `${e.path}: 三项均不高于基线且已落入政策上限（--update-baseline 将剪除）`,
        });
      }
    } else {
      const over = overMetrics(e, policy);
      if (over.length) {
        newPaths.add(e.path);
        const decoderHint = e.pureDecoderRejection ? `；decoder 豁免被拒：${e.pureDecoderRejection}` : '';
        for (const m of over) {
          violations.push({
            path: e.path,
            kind: 'new-over-policy',
            metric: m,
            current: e[m],
            baseline: null,
            limit: policy[LIMIT_KEY[m]],
            message: `${e.path}: ${m} ${e[m]} > limit ${policy[LIMIT_KEY[m]]}（新增越界${decoderHint}）`,
          });
        }
      }
    }
  }

  for (const path of Object.keys(grandfathered).sort()) {
    if (scanned.has(path)) continue;
    counts.stale += 1;
    warnings.push({
      path,
      kind: 'stale',
      message: `${path}: 基线路径已不在扫描结果中（该删了，--update-baseline 清理，契约 205②）`,
    });
  }

  for (const pe of parseErrors) {
    violations.push({
      path: pe.path,
      kind: 'parse-error',
      metric: null,
      current: pe.count,
      baseline: null,
      limit: null,
      message: `${pe.path}: 解析失败（${pe.count} 条 parseDiagnostics）—— 坏解析会少计，拒绝假绿`,
    });
  }

  counts.newOverPolicy = newPaths.size;
  counts.grandfatheredGrowth = growthPaths.size;
  counts.tightenable = tightPaths.size;
  const sorted = sortViolations(violations);
  return { ok: sorted.length === 0, violations: sorted, warnings, counts };
}

// ------------------------------------------------------------ baseline/history

/**
 * 重放历史账本。返回 projection（路径 → 当前指标）与错误列表。
 * 规则：每条 from 必须等于该路径上一条 to（首条全 0）；seed 只能作首行且 from 全 0；
 * lower 要求三项 <= from 且至少一项严格小于；accept 至少一项严格大于；
 * prune 的 to 必须全 0，并把该路径从投影移除。
 */
export function replayHistory(history) {
  const errors = [];
  if (!Array.isArray(history)) return { projection: {}, errors: ['history 必须是数组'] };
  const last = new Map();
  const projection = Object.create(null);
  history.forEach((row, i) => {
    const where = `history[${i}]`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      errors.push(`${where}: 必须是对象`);
      return;
    }
    if (!isValidBaselineKey(row.path)) {
      errors.push(`${where}: 非法路径 ${JSON.stringify(row.path)}`);
      return;
    }
    if (!metricsShape(row.from) || !metricsShape(row.to)) {
      errors.push(`${where}: from/to 必须是含三项非负整数的对象`);
      return;
    }
    const first = !last.has(row.path);
    const prev = first ? zeroMetrics() : last.get(row.path);
    if (!sameMetrics(row.from, prev)) {
      errors.push(`${where}: from 必须等于 ${row.path} 上一条 to（首条必须全 0）`);
    }
    if (row.action === 'seed') {
      if (!first) errors.push(`${where}: seed 只能作为该路径的首行`);
      if (!sameMetrics(row.from, zeroMetrics())) errors.push(`${where}: seed 的 from 必须全 0`);
    } else if (row.action === 'lower') {
      if (!lteMetrics(row.to, row.from)) errors.push(`${where}: lower 的 to 不得高于 from`);
      else if (!anyStrictlyLess(row.to, row.from)) errors.push(`${where}: lower 至少一项必须严格小于 from`);
    } else if (row.action === 'accept') {
      if (!anyStrictlyGreater(row.to, row.from)) errors.push(`${where}: accept 至少一项必须严格大于 from`);
    } else if (row.action === 'prune') {
      if (!sameMetrics(row.to, zeroMetrics())) errors.push(`${where}: prune 的 to 必须全 0`);
    } else {
      errors.push(`${where}: 未知 action ${JSON.stringify(row.action)}（只允许 seed/lower/accept/prune）`);
    }

    if (row.action === 'prune') delete projection[row.path];
    else projection[row.path] = metricsOf(row.to);
    last.set(row.path, metricsOf(row.to));
  });
  return { projection, errors };
}

/**
 * policy 账本校验（加载侧，与 history 的 replay+compareProjection 对等）。
 *
 * 只有 history 有链式校验是不够的：代码里同时改阈值常量、再把基线 policy 一起改掉
 * （policyHistory 留空）会让「改阈值」完全无痕。initialPolicy 是 seed 时写入的初始
 * 锚点，此后不许改；任一 policy 变更都必须由 --accept-policy-change 追加一行
 * {from, to}，因此「末行 to ≠ policy」只能来自手改。
 */
export function validatePolicyHistory(policyHistory, initialPolicy, policy) {
  const errors = [];
  let prev = policyOf(initialPolicy);
  policyHistory.forEach((row, i) => {
    if (!samePolicy(row.from, prev)) {
      const target = i === 0 ? 'initialPolicy（初始锚点）' : `policyHistory[${i - 1}].to`;
      errors.push(`policyHistory[${i}]: from 必须等于 ${target}（policy 变更必须 --accept-policy-change --reason "<理由>" 追加记录）`);
    }
    prev = policyOf(row.to);
  });
  if (!samePolicy(prev, policy)) {
    if (policyHistory.length === 0) {
      errors.push(
        `initialPolicy（初始锚点 ${policyDump(prev)}）与 policy（${policyDump(policy)}）不一致：` +
          '改阈值必须 --accept-policy-change --reason "<理由>" 追加 policyHistory 行',
      );
    } else {
      errors.push(
        `policyHistory 末行 to（${policyDump(prev)}）与 policy（${policyDump(policy)}）不一致：` +
          '改阈值必须 --accept-policy-change --reason "<理由>" 追加 policyHistory 行',
      );
    }
  }
  return errors;
}

function compareProjection(projection, grandfathered) {
  const errors = [];
  const replayKeys = Object.keys(projection).sort();
  const baseKeys = Object.keys(grandfathered).sort();
  for (const key of baseKeys) {
    if (!Object.hasOwn(projection, key)) {
      errors.push(`grandfathered 多出 ${key}：history 重放结果里没有它（baseline 被手改或未同步历史）`);
      continue;
    }
    for (const m of METRICS) {
      if (projection[key][m] !== grandfathered[key][m]) {
        errors.push(
          `${key}: grandfathered.${m}=${grandfathered[key][m]} 与 history 重放结果 ${projection[key][m]} 不一致（不准手改数字，必须追加 lower/accept/prune 行）`,
        );
      }
    }
  }
  for (const key of replayKeys) {
    if (!Object.hasOwn(grandfathered, key)) {
      errors.push(`history 重放产生了 ${key}，但 grandfathered 缺少它（投影必须逐条一致）`);
    }
  }
  return errors;
}

/**
 * 解析并校验基线文本（纯函数）。
 * expectedPolicy 默认等于代码 POLICY；allowPolicyMismatch 仅供 --accept-policy-change 读旧基线。
 */
export function parseBaseline(rawText, { expectedPolicy = POLICY, allowPolicyMismatch = false } = {}) {
  const errors = [];
  const fail = () => ({
    ok: false,
    errors,
    policy: null,
    initialPolicy: null,
    grandfathered: {},
    history: [],
    policyHistory: [],
    comment: null,
    policyMismatch: false,
  });

  let raw;
  try {
    raw = JSON.parse(rawText);
  } catch (err) {
    errors.push(`JSON 解析失败：${err.message}`);
    return fail();
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push('顶层必须是对象');
    return fail();
  }
  for (const key of ['policy', 'grandfathered', 'history']) {
    if (!(key in raw)) errors.push(`缺少顶层键 ${key}`);
  }
  if (errors.length) return fail();

  if (!policyShape(raw.policy)) {
    errors.push('policy 必须是含 maxBranches/maxStatements/maxBytes（非负整数）与 metricVersion/parserVersion（非空字符串）的对象');
  }
  // initialPolicy 是 seed 时的初始锚点（写入时自动生成）。缺了它，policyHistory 为空时
  // 「代码阈值 + 基线 policy 一起手改」就没有任何可判依据 —— 因此 fail-closed。
  if (!policyShape(raw.initialPolicy)) {
    errors.push('initialPolicy 缺失或形状非法：基线必须带初始 policy 锚点（seed / 写入时自动生成），否则阈值手改无从判定');
  }
  const policyMismatch = policyShape(raw.policy) && !samePolicy(raw.policy, expectedPolicy);
  if (policyMismatch) {
    const detail = `policy 不一致（代码 ${policyDump(expectedPolicy)} / 基线 ${policyDump(raw.policy)}）；改阈值或版本必须 --accept-policy-change --reason "<理由>"`;
    if (!allowPolicyMismatch) errors.push(detail);
  }

  if (!raw.grandfathered || typeof raw.grandfathered !== 'object' || Array.isArray(raw.grandfathered)) {
    errors.push('grandfathered 必须是对象');
  } else {
    for (const [path, value] of Object.entries(raw.grandfathered)) {
      if (!isValidBaselineKey(path)) {
        errors.push(`grandfathered 键非法：${JSON.stringify(path)}（必须是规范化 POSIX 仓库相对路径）`);
        continue;
      }
      if (!metricsShape(value)) errors.push(`grandfathered[${path}] 必须是含三项非负整数的对象`);
    }
  }

  if (!Array.isArray(raw.history)) {
    errors.push('history 必须是数组');
  } else {
    raw.history.forEach((row, i) => {
      const where = `history[${i}]`;
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        errors.push(`${where}: 必须是对象`);
        return;
      }
      if (!isValidDate(row.date)) errors.push(`${where}: date 必须是 YYYY-MM-DD（真实存在的日期）`);
      if (!isValidBaselineKey(row.path)) errors.push(`${where}: 非法路径 ${JSON.stringify(row.path)}`);
      if (!['seed', 'lower', 'accept', 'prune'].includes(row.action)) errors.push(`${where}: 非法 action ${JSON.stringify(row.action)}`);
      if (!metricsShape(row.from) || !metricsShape(row.to)) errors.push(`${where}: from/to 必须是含三项非负整数的对象`);
      const reason = typeof row.reason === 'string' ? row.reason.trim() : '';
      if (!reason) errors.push(`${where}: reason 不能为空`);
      else if (row.reason.length > MAX_REASON) errors.push(`${where}: reason 超过 ${MAX_REASON} 字符`);
    });
  }

  let policyHistory = [];
  if (raw.policyHistory !== undefined) {
    if (!Array.isArray(raw.policyHistory)) {
      errors.push('policyHistory 必须是数组');
    } else {
      policyHistory = raw.policyHistory;
      policyHistory.forEach((row, i) => {
        const where = `policyHistory[${i}]`;
        if (!row || typeof row !== 'object' || Array.isArray(row)) {
          errors.push(`${where}: 必须是对象`);
          return;
        }
        if (!isValidDate(row.date)) errors.push(`${where}: date 必须是 YYYY-MM-DD（真实存在的日期）`);
        if (!policyShape(row.from) || !policyShape(row.to)) errors.push(`${where}: from/to 必须是完整 policy 对象`);
        const reason = typeof row.reason === 'string' ? row.reason.trim() : '';
        if (!reason) errors.push(`${where}: reason 不能为空`);
        else if (row.reason.length > MAX_REASON) errors.push(`${where}: reason 超过 ${MAX_REASON} 字符`);
      });
    }
  }

  if (errors.length) return fail();

  // policy 账本与 history 对等：链式 from 校验 + 末行 to（无行时为初始锚点）必须等于 policy。
  errors.push(...validatePolicyHistory(policyHistory, raw.initialPolicy, raw.policy));
  if (errors.length) return fail();

  const replay = replayHistory(raw.history);
  errors.push(...replay.errors);
  if (!errors.length) errors.push(...compareProjection(replay.projection, raw.grandfathered));
  if (errors.length) return fail();

  const grandfathered = Object.create(null);
  for (const [key, value] of Object.entries(raw.grandfathered)) grandfathered[key] = metricsOf(value);

  return {
    ok: true,
    errors: [],
    policy: raw.policy,
    initialPolicy: policyOf(raw.initialPolicy),
    grandfathered,
    history: raw.history,
    policyHistory,
    comment: typeof raw.$comment === 'string' ? raw.$comment : null,
    policyMismatch,
  };
}

/**
 * 序列化基线。initialPolicy 缺省取当前 policy —— 只对「新建 / seed」的写入路径成立；
 * 已加载基线的更新路径必须把 parseBaseline 返回的 initialPolicy 原样传回（锚点不可改）。
 */
export function serializeBaseline({ policy, initialPolicy, grandfathered, history, policyHistory = [], comment }) {
  const sorted = Object.create(null);
  for (const key of Object.keys(grandfathered).sort()) sorted[key] = metricsOf(grandfathered[key]);
  const out = {
    $comment: comment ?? buildComment(today()),
    policy: policyOf(policy),
    initialPolicy: policyOf(initialPolicy ?? policy),
    grandfathered: sorted,
    history,
    policyHistory,
  };
  return `${JSON.stringify(out, null, 2)}\n`;
}

function buildComment(date) {
  return (
    `arch-budget-guard baseline. Metric ${METRIC_VERSION}: TypeScript AST branch nodes ` +
    '(IfStatement, ConditionalExpression, SwitchStatement, CaseClause, For/ForIn/ForOf/While/Do, ' +
    'CatchClause, BinaryExpression with &&/||/??), ts.isStatement statements, and UTF-8 bytes. ' +
    'Universe: src/**/*.{ts,tsx,mts,cts} + mobile/src/**/*.{ts,tsx,mts,cts}, excluding *.test.*, *.spec.*, *.d.ts/*.d.mts/*.d.cts, ' +
    '__fixtures__/**, fixtures/**; symlinks skipped; POSIX repo-relative keys. History is authoritative; ' +
    'grandfathered is its projection and must replay exactly. Ratchet: every lower/prune/accept appends a ' +
    'dated history row; raises and new debt require --accept-regression <path> --reason <text>. ' +
    'Do not seed from a dirty shared worktree. ' +
    `Generated with typescript ${ts.version} on ${date}.`
  );
}

// ------------------------------------------------------------------ update plan

/**
 * 校验一条 --accept-regression 是否成立（路径归一化后）。
 *
 * 「是否越界」只对**基线外**（新债）成立：祖父条目一旦 policy 放宽后落入新阈值，
 * 它依然受 M1「只减不增」约束，此时上涨仍必须可接受 —— 否则放宽阈值会让祖父文件
 * 卡在「accept 被拒（未越界）/ plan 又要求 accept」的死角。
 */
export function validateRegression(rawPath, current, grandfathered, policy = POLICY) {
  const path = normalizePath(rawPath);
  if (!isValidBaselineKey(path)) {
    return { ok: false, error: `--accept-regression ${JSON.stringify(rawPath)}：必须是 src/ 或 mobile/src/ 下的规范化 POSIX 路径（禁止绝对路径、'..' 段、盘符、重复/尾随斜杠）` };
  }
  if (!current) return { ok: false, error: `--accept-regression ${path}：当前扫描结果中不存在该路径` };
  const base = Object.hasOwn(grandfathered, path) ? grandfathered[path] : undefined;
  if (base) {
    if (!anyStrictlyGreater(current, base)) {
      return { ok: false, error: `--accept-regression ${path}：指标未严格高于基线，无需接受` };
    }
    return { ok: true, path };
  }
  if (inPolicy(current, policy)) return { ok: false, error: `--accept-regression ${path}：文件未越界，无需接受` };
  return { ok: true, path };
}

function describeDelta(from, to) {
  return METRICS.filter((m) => from[m] !== to[m])
    .map((m) => `${m} ${from[m]}→${to[m]}`)
    .join(', ');
}

/**
 * 计算下一版基线（纯函数，不写盘）。
 * 下调 / 剪除自动追加 lower / prune 行；上涨或新增越界必须由 accepts 显式覆盖，
 * 否则整次拒绝（errors 非空）。
 *
 * fail-closed 两条：①扫描里有 parse error 就整次拒绝 —— 坏解析会少计，此时生成的
 * 下一版会把「读不出数字」的路径当成「文件没了」而剪掉祖父条目；②reason 超过
 * MAX_REASON 一律拒绝 —— 否则会写出一份加载器自己都不收的基线。
 */
export function planBaselineUpdate({
  entries,
  baseline,
  accepts = [],
  acceptPolicyChange = false,
  reason = '',
  date = today(),
  parseErrors = [],
}) {
  const errors = [];
  for (const pe of parseErrors) {
    errors.push(`${pe.path}: 解析失败（${pe.count} 条 parseDiagnostics）—— 坏解析会少计，拒绝据此更新基线`);
  }
  // 写路径与加载路径同一口径：扫描根/归一化若产生加载侧不接受的键，整次拒绝、零写入
  // （否则会出现「写成功 + 立刻读不回」）。
  for (const e of entries) {
    if (!isValidBaselineKey(e.path)) errors.push(`${e.path}: 扫描路径不是合法基线键，拒绝写入`);
  }
  const byPath = new Map(entries.map((e) => [e.path, e]));
  const reasonText = normalizeText(reason);
  if (reasonText.length > MAX_REASON) {
    errors.push(`--reason 超过 ${MAX_REASON} 字符（${reasonText.length}）—— 写进基线后加载器会拒绝，整次拒绝`);
  }
  // 日期会原样写进 history / policyHistory；非法日期会让写出的基线在下次 check 时
  // 被自身加载器拒绝（与 seed 同一条 fail-closed）。
  if (!isValidDate(date)) {
    errors.push(`date 必须是 YYYY-MM-DD（真实存在的日期），收到 ${JSON.stringify(date)}`);
  }
  const history = [...baseline.history];
  const policyHistory = [...baseline.policyHistory];
  const nextGrand = Object.create(null);
  const usedAccepts = new Set();
  let lowered = 0;
  let pruned = 0;
  let accepted = 0;
  let policyHistoryAdded = 0;

  let policy = policyOf(POLICY);
  if (acceptPolicyChange) {
    if (!reasonText) errors.push('--accept-policy-change 必须提供 --reason "<理由>"');
    else if (samePolicy(baseline.policy, POLICY)) errors.push('policy 已与代码一致，无需 --accept-policy-change');
    else {
      policyHistory.push({ date, from: policyOf(baseline.policy), to: policyOf(POLICY), reason: reasonText });
      policyHistoryAdded = 1;
    }
  } else if (!samePolicy(baseline.policy, POLICY)) {
    errors.push(`policy 不一致（代码 ${policyDump(POLICY)} / 基线 ${policyDump(baseline.policy)}）；必须 --accept-policy-change --reason "<理由>"`);
  }

  if (accepts.length && !reasonText) errors.push('--accept-regression 必须同时提供 --reason "<理由>"（会写入带日期的 accept 行）');

  const acceptSet = new Set();
  for (const raw of accepts) {
    const res = validateRegression(raw, byPath.get(normalizePath(raw)), baseline.grandfathered, POLICY);
    if (!res.ok) errors.push(res.error);
    else acceptSet.add(res.path);
  }

  const sortedEntries = [...entries].sort((a, b) => a.path.localeCompare(b.path));
  for (const e of sortedEntries) {
    const base = Object.hasOwn(baseline.grandfathered, e.path) ? baseline.grandfathered[e.path] : undefined;
    if (!base) {
      if (!inPolicy(e, POLICY)) {
        if (!acceptSet.has(e.path)) {
          errors.push(`${e.path}: 新增越界（${overMetrics(e, POLICY).map((m) => `${m} ${e[m]} > ${POLICY[LIMIT_KEY[m]]}`).join('、')}）未被 --accept-regression 显式接受`);
          continue;
        }
        usedAccepts.add(e.path);
        history.push({ date, path: e.path, action: 'accept', from: zeroMetrics(), to: metricsOf(e), reason: reasonText });
        accepted += 1;
        nextGrand[e.path] = metricsOf(e);
      }
      continue;
    }

    const growth = METRICS.filter((m) => e[m] > base[m]);
    const drop = METRICS.some((m) => e[m] < base[m]);
    if (growth.length) {
      if (!acceptSet.has(e.path)) {
        errors.push(`${e.path}: ${growth.map((m) => `${m} ${e[m]} > baseline ${base[m]}`).join('、')} 高于基线且未被 --accept-regression 显式接受`);
        continue;
      }
      usedAccepts.add(e.path);
      history.push({ date, path: e.path, action: 'accept', from: metricsOf(base), to: metricsOf(e), reason: reasonText });
      accepted += 1;
    } else if (drop) {
      history.push({ date, path: e.path, action: 'lower', from: metricsOf(base), to: metricsOf(e), reason: `实测下降：${describeDelta(base, e)}` });
      lowered += 1;
    }

    if (growth.length === 0 && inPolicy(e, POLICY)) {
      // 三项都不高于基线且已落入政策：祖父条目该剪了（from 必须是上一条 to，即当前值）。
      // 本轮刚被 accept 的上涨不在此列 —— 剪除只兑现「没有上涨」的收紧，与 evaluate 的
      // pruneCandidate 判据同源；否则「放水一次 + 剪掉条目」会在同一次 update 里静默完成。
      history.push({ date, path: e.path, action: 'prune', from: metricsOf(e), to: zeroMetrics(), reason: '已落入政策上限，移出祖父基线' });
      pruned += 1;
    } else {
      nextGrand[e.path] = metricsOf(e);
    }
  }

  for (const path of Object.keys(baseline.grandfathered).sort()) {
    if (byPath.has(path)) continue;
    history.push({
      date,
      path,
      action: 'prune',
      from: metricsOf(baseline.grandfathered[path]),
      to: zeroMetrics(),
      reason: '路径已不在扫描结果中，清理失效基线（契约 205②）',
    });
    pruned += 1;
  }

  for (const path of acceptSet) {
    if (!usedAccepts.has(path)) errors.push(`--accept-regression ${path}：当前不需要接受（未越界或未高于基线）`);
  }

  if (errors.length) {
    return { ok: false, errors, next: null, counts: { lowered: 0, pruned: 0, accepted: 0, historyAdded: 0, policyHistoryAdded: 0 } };
  }
  // initialPolicy 必须原样继承（CLI 路径经 parseBaseline 已强制其存在；纯函数调用方的
  // 手搭 baseline 无锚点时，取基线 policy 作为等价锚点，绝不提升为代码 POLICY）。
  const initialPolicy = policyShape(baseline.initialPolicy) ? policyOf(baseline.initialPolicy) : policyOf(baseline.policy);
  return {
    ok: true,
    errors: [],
    next: { policy, initialPolicy, grandfathered: nextGrand, history, policyHistory },
    counts: {
      lowered,
      pruned,
      accepted,
      historyAdded: history.length - baseline.history.length,
      policyHistoryAdded,
    },
  };
}

/**
 * 缺失基线时建立 seed：只收当前越界的文件，每个路径一行 seed。
 * 与 update 同一条 fail-closed：parse error 或超长理由直接拒绝（调用方因此零写入）。
 */
export function seedBaseline({ entries, policy = POLICY, reason, date = today(), parseErrors = [] }) {
  if (parseErrors.length) {
    throw new Error(
      `解析失败时拒绝 seed（坏解析会少计，可能把读不出数字的越界文件漏出基线）：\n  - ${parseErrors
        .map((pe) => `${pe.path}（${pe.count} 条 parseDiagnostics）`)
        .join('\n  - ')}`,
    );
  }
  const reasonText = normalizeText(reason);
  // 空理由会让写出的 history 行在下次 check 时被自身加载器判非法（「写成功 + 立刻
  // 读不回」）。CLI 已拦，这里再挡一层，保证任何调用方都写不出坏账本。
  if (!reasonText) {
    throw new Error('seed 必须提供非空 --reason（写入 history 行；空理由会被加载器拒绝）');
  }
  if (reasonText.length > MAX_REASON) {
    throw new Error(`--reason 超过 ${MAX_REASON} 字符（${reasonText.length}）—— 写进基线后加载器会拒绝，拒绝 seed`);
  }
  const badPaths = entries.filter((e) => !isValidBaselineKey(e.path)).map((e) => e.path);
  if (badPaths.length) {
    throw new Error(
      `拒绝 seed：扫描路径不是合法基线键（写出的基线会被自身加载器拒绝）：\n  - ${badPaths.join('\n  - ')}`,
    );
  }
  if (!isValidDate(date)) {
    throw new Error(`seed 的 date 必须是合法的 YYYY-MM-DD（收到 ${JSON.stringify(date)}）`);
  }
  const grandfathered = Object.create(null);
  const history = [];
  const over = entries.filter((e) => !inPolicy(e, policy)).sort((a, b) => a.path.localeCompare(b.path));
  for (const e of over) {
    grandfathered[e.path] = metricsOf(e);
    history.push({ date, path: e.path, action: 'seed', from: zeroMetrics(), to: metricsOf(e), reason: reasonText });
  }
  // initialPolicy：seed 时的初始锚点，后续 policy 变更只能追加 policyHistory 行，锚点永不改写。
  return { policy: policyOf(policy), initialPolicy: policyOf(policy), grandfathered, history, policyHistory: [] };
}

// ---------------------------------------------------------------- atomic write

let tmpSeq = 0;

/** Windows 上 rename 撞占用类错误时的退避（与 src/main/util/atomicFile.ts 同预算；
 *  基线写入是秒级人工操作，1.69s 的退避上限可以接受）。 */
const RENAME_RETRY_DELAYS_MS = [60, 180, 450, 1000];

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * rename 的占用类错误退避重试（rename / delays 可注入，供单测证明重试真的发生）。
 * 有界：attempt 0..delays.length；超出直接抛，不会死循环。
 */
export function renameWithRetry(tmp, path, rename = renameSync, delays = RENAME_RETRY_DELAYS_MS) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      rename(tmp, path);
      return;
    } catch (err) {
      const retryable = err && ['EPERM', 'EACCES', 'EBUSY'].includes(err.code);
      if (!retryable || attempt >= delays.length) throw err;
      if (delays[attempt] > 0) sleepSync(delays[attempt]);
    }
  }
}

/**
 * 原子写 + 加载后改写检测（契约 298）。
 *
 * 并发语义如实声明：写前重读原文、与加载时文本逐字节比较，不同即拒绝 —— 这能拦住
 * 「A 加载 → B 写入 → A 覆盖」的常见丢更新形态，但 check 与 rename 之间仍有 TOCTOU
 * 窗口（stdlib 无 CAS）。rename 本身原子；Windows 占用类错误（EPERM/EACCES/EBUSY）
 * 退避重试。tmp 名按 pid + 自增序号唯一，finally 清理。
 */
export function writeBaselineAtomic(
  path,
  nextText,
  originalText,
  rename = renameSync,
  delays = RENAME_RETRY_DELAYS_MS,
  remove = rmSync,
) {
  const current = existsSync(path) ? readFileSync(path, 'utf8') : '';
  if (current !== originalText) {
    throw new Error(`基线在加载后被其他进程改写（${path}），拒绝覆盖（契约 298：并发写不得丢失更新）`);
  }
  const tmp = `${path}.tmp-${process.pid}-${Date.now()}-${tmpSeq++}`;
  try {
    writeFileSync(tmp, nextText, 'utf8');
    renameWithRetry(tmp, path, rename, delays);
  } finally {
    // 清理失败不得覆盖 rename 的原始错误（Windows 上 AV/索引器占用 tmp 会抛 EBUSY）。
    // 如实声明：清理失败会残留 tmp，本脚本没有孤儿清理，需人工或仓库卫生门禁处理。
    try {
      if (existsSync(tmp)) remove(tmp, { force: true });
    } catch {
      /* 保留原始错误 */
    }
  }
}

// ------------------------------------------------------------------ CLI common

class UsageError extends Error {}

function parseArgs(argv) {
  const out = {
    selftest: false,
    report: false,
    json: false,
    updateBaseline: false,
    acceptRegressions: [],
    acceptPolicyChange: false,
    reason: '',
    root: PKG_ROOT,
    baseline: DEFAULT_BASELINE,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = () => {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith('--')) throw new UsageError(`${arg} 缺少取值`);
      i += 1;
      return v;
    };
    switch (arg) {
      case '--selftest':
        out.selftest = true;
        break;
      case '--report':
        out.report = true;
        break;
      case '--json':
        out.json = true;
        break;
      case '--update-baseline':
        out.updateBaseline = true;
        break;
      case '--accept-policy-change':
        out.acceptPolicyChange = true;
        break;
      case '--accept-regression':
        out.acceptRegressions.push(value());
        break;
      case '--reason':
        out.reason = value();
        break;
      case '--root':
        out.root = resolve(value());
        break;
      case '--baseline':
        out.baseline = resolve(value());
        break;
      case '--help':
      case '-h':
        out.help = true;
        break;
      case '--':
        // 裸 `--` 按惯例是「选项结束」标记；本工具没有位置参数，接受并忽略。
        break;
      default:
        throw new UsageError(`未知参数：${arg}`);
    }
  }
  return out;
}

function loadBaselineOrThrow(path, { allowPolicyMismatch = false } = {}) {
  if (!existsSync(path)) {
    throw new Error(
      `基线缺失：${path}\n  seed：node scripts/arch-budget-guard.mjs --update-baseline --reason "seed from frozen HEAD <sha> (<date>): <N> pre-existing over-policy files"`,
    );
  }
  const text = readFileSync(path, 'utf8');
  const state = parseBaseline(text, { allowPolicyMismatch });
  if (!state.ok) throw new Error(`基线非法（${path}）：\n  - ${state.errors.join('\n  - ')}`);
  return { ...state, text };
}

export function loadScanOrThrow(opts) {
  const scan = scanRoot({ root: opts.root });
  if (scan.scanned === 0) {
    throw new Error('扫描到 0 个文件 —— 扫描根或排除规则失效（拒绝假绿，契约 205③）');
  }
  // 两个根各自都必须产出产品文件：只校验全局 >0 时，把 mobile/src 清空仍会绿
  // （只剩 src 的几百个文件），等于静默少扫半个应用。
  const emptyRoots = Object.entries(scan.rootCounts)
    .filter(([, count]) => count === 0)
    .map(([root]) => root);
  if (emptyRoots.length) {
    throw new Error(
      `扫描根未产出任何产品文件：${emptyRoots.join('、')}（拒绝假绿：两个根都必须有产品源码）`,
    );
  }
  return scan;
}

function printSummary(scan, counts, baselineCount) {
  const s = scan.skipped;
  console.log(
    `arch-budget-guard: 扫描 ${scan.scanned} 个文件（根 ${scan.roots.join(' + ')}；` +
      `跳过 test ${s.tests} / spec ${s.specs} / d.ts ${s.declarations} / fixture ${s.fixtures} / symlink ${s.symlinks}）；` +
      `grandfathered ${baselineCount}；新增越界 ${counts.newOverPolicy}；基线增长 ${counts.grandfatheredGrowth}；` +
      `失效 ${counts.stale}；可收紧 ${counts.tightenable}。`,
  );
  if (counts.stale > 0) {
    console.warn(`arch-budget-guard: 失效 ${counts.stale}（该删了，--update-baseline 清理，契约 205②）`);
  }
  if (counts.tightenable > 0) {
    console.warn(`arch-budget-guard: 可收紧 ${counts.tightenable}（--update-baseline 下调/剪除）`);
  }
}

function printViolations(violations) {
  if (!violations.length) return;
  console.error(`\narch-budget-guard: ${violations.length} 条违规：`);
  for (const v of violations) console.error(`  ${v.message}`);
}

function printWarnings(warnings) {
  if (!warnings.length) return;
  for (const w of warnings) console.warn(`  ${w.message}`);
}

function checkResultJson(scan, evaluation, opts, baselineCount) {
  return {
    ok: evaluation.ok,
    policy: policyOf(POLICY),
    metricVersion: POLICY.metricVersion,
    parserVersion: POLICY.parserVersion,
    baselinePath: opts.baseline,
    scanned: scan.scanned,
    skipped: scan.skipped,
    grandfathered: baselineCount,
    // functions 只报告、永不参与判定；放在这里是为了让 --json 消费者能看到它。
    functionsTotal: scan.entries.reduce((sum, e) => sum + (e.functions ?? 0), 0),
    counts: evaluation.counts,
    violations: evaluation.violations,
    warnings: evaluation.warnings,
  };
}

// --------------------------------------------------------------------- check

function cmdCheck(opts) {
  const baseline = loadBaselineOrThrow(opts.baseline);
  const scan = loadScanOrThrow(opts);
  const evaluation = evaluate(scan.entries, baseline.grandfathered, POLICY, scan.parseErrors);
  const baselineCount = Object.keys(baseline.grandfathered).length;

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(checkResultJson(scan, evaluation, opts, baselineCount), null, 2)}\n`);
  } else {
    printSummary(scan, evaluation.counts, baselineCount);
    printWarnings(evaluation.warnings);
    printViolations(evaluation.violations);
    if (evaluation.ok) console.log('arch-budget-guard: OK');
    else console.error('arch-budget-guard: 门禁失败（棘轮只减不增；重构或显式 --accept-regression 并留下理由）');
  }
  // 用 exitCode 而非 process.exit()：stdout 接管道时 write 是异步的，立即 exit 会把
  // >64KiB 的 --json 载荷截断成非法 JSON。让事件循环自然退出即可完整 flush。
  process.exitCode = evaluation.ok ? 0 : 1;
}

// -------------------------------------------------------------------- report

function grandfatheredList(grandfathered) {
  return Object.entries(grandfathered).sort((a, b) => b[1].branches - a[1].branches || a[0].localeCompare(b[0]));
}

function metricLine(m) {
  return METRICS.map((key) => `${key} ${m[key]}/${POLICY[LIMIT_KEY[key]]} (${(m[key] / POLICY[LIMIT_KEY[key]]).toFixed(2)}x)`).join('  ');
}

function headroomList(entries) {
  return entries
    .filter((e) => inPolicy(e, POLICY))
    .map((e) => ({ entry: e, worst: Math.max(...METRICS.map((m) => e[m] / POLICY[LIMIT_KEY[m]])) }))
    .sort((a, b) => b.worst - a.worst || a.entry.path.localeCompare(b.entry.path))
    .slice(0, 10);
}

function cmdReport(opts) {
  const baseline = loadBaselineOrThrow(opts.baseline);
  const scan = loadScanOrThrow(opts);
  const evaluation = evaluate(scan.entries, baseline.grandfathered, POLICY, scan.parseErrors);
  const baselineCount = Object.keys(baseline.grandfathered).length;
  const headroom = headroomList(scan.entries);

  if (opts.json) {
    const payload = {
      ...checkResultJson(scan, evaluation, opts, baselineCount),
      reportOnly: true,
      grandfatheredEntries: grandfatheredList(baseline.grandfathered).map(([path, m]) => ({ path, ...metricsOf(m) })),
      headroom: headroom.map(({ entry, worst }) => ({
        path: entry.path,
        branches: entry.branches,
        statements: entry.statements,
        bytes: entry.bytes,
        functions: entry.functions ?? 0,
        worstRatio: Number(worst.toFixed(4)),
      })),
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }

  console.log('REPORT ONLY — 不作为门禁');
  printSummary(scan, evaluation.counts, baselineCount);

  const entries = grandfatheredList(baseline.grandfathered);
  console.log(`\ngrandfathered（${entries.length} 条，按 branches 降序）：`);
  for (const [path, m] of entries) console.log(`  ${path}  ${metricLine(m)}`);

  console.log('\n余量榜（政策内最接近上限的 10 个文件，仅信息性）：');
  if (!headroom.length) console.log('  （无政策内文件）');
  for (const { entry } of headroom) {
    console.log(`  ${entry.path}  ${metricLine(entry)}  functions ${entry.functions ?? 0}`);
  }

  if (evaluation.warnings.length) {
    console.log('\n告警：');
    printWarnings(evaluation.warnings);
  }
  if (evaluation.violations.length) {
    console.log('\n当前违规（REPORT ONLY，不影响退出码）：');
    for (const v of evaluation.violations) console.log(`  ${v.message}`);
  }
  console.log('\n提示：REPORT ONLY 不作为门禁；自动化请用默认模式或 --json 的退出码。');
}

// -------------------------------------------------------------------- update

function cmdUpdate(opts) {
  const exists = existsSync(opts.baseline);
  const prevText = exists ? readFileSync(opts.baseline, 'utf8') : '';
  const reason = normalizeText(opts.reason);
  const date = today();

  if (opts.acceptRegressions.length && !reason) {
    throw new Error('--accept-regression 必须同时提供 --reason "<理由>"（会写入带日期的 accept 行）');
  }
  if (opts.acceptPolicyChange && !reason) {
    throw new Error('--accept-policy-change 必须提供 --reason "<理由>"');
  }
  // 理由会原样写进 history/policyHistory；超长必须在写盘前拒绝，否则写出的基线
  // 在下次 check 时会被自身加载器判非法（「写成功 + 立刻读不回」是最坏的假绿）。
  if (reason.length > MAX_REASON) {
    throw new Error(`--reason 超过 ${MAX_REASON} 字符（${reason.length}）—— 写进基线后加载器会拒绝，拒绝写入`);
  }

  let baseline = null;
  if (exists) {
    baseline = loadBaselineOrThrow(opts.baseline, { allowPolicyMismatch: opts.acceptPolicyChange });
    if (opts.acceptPolicyChange && samePolicy(baseline.policy, POLICY)) {
      throw new Error('policy 已与代码一致，无需 --accept-policy-change');
    }
  }
  const scan = loadScanOrThrow(opts);

  // 坏解析会少计：此时 entries 少了这些路径，任何 prune/lower 都是基于假数字的决策。
  // update 与 seed 都整次拒绝，零写入（契约 203：门禁不能把「读不出」当成「不存在」）。
  if (scan.parseErrors.length) {
    throw new Error(
      `扫描发现解析失败，拒绝更新基线（零写入）：\n  - ${scan.parseErrors
        .map((pe) => `${pe.path}（${pe.count} 条 parseDiagnostics）`)
        .join('\n  - ')}`,
    );
  }

  if (!exists) {
    if (opts.acceptRegressions.length) throw new Error('基线缺失时执行 seed，不接受 --accept-regression');
    if (opts.acceptPolicyChange) throw new Error('基线缺失时执行 seed，不接受 --accept-policy-change');
    if (!reason) {
      throw new Error(
        `基线缺失：${opts.baseline}\n  seed 必须提供 --reason：node scripts/arch-budget-guard.mjs --update-baseline --reason "seed from frozen HEAD <sha> (<date>): <N> pre-existing over-policy files"`,
      );
    }
    const next = seedBaseline({ entries: scan.entries, policy: POLICY, reason, date });
    const text = serializeBaseline(next);
    writeBaselineAtomic(opts.baseline, text, '');
    const counts = {
      written: true,
      lowered: 0,
      pruned: 0,
      accepted: 0,
      refusals: 0,
      historyAdded: next.history.length,
      policyHistoryAdded: 0,
    };
    printUpdateResult(opts, scan, next, counts);
    return;
  }

  const plan = planBaselineUpdate({
    entries: scan.entries,
    baseline,
    accepts: opts.acceptRegressions,
    acceptPolicyChange: opts.acceptPolicyChange,
    reason,
    date,
  });
  if (!plan.ok) {
    throw new Error(`基线更新被拒绝（零写入）：\n  - ${plan.errors.join('\n  - ')}`);
  }

  let nextText = serializeBaseline({ ...plan.next, comment: baseline.comment ?? undefined });
  if (nextText === prevText) {
    const counts = {
      written: false,
      lowered: 0,
      pruned: 0,
      accepted: 0,
      refusals: 0,
      historyAdded: 0,
      policyHistoryAdded: 0,
    };
    printUpdateResult(opts, scan, plan.next, counts);
    return;
  }
  // 内容确有变化：$comment 按当日重生成（no-op 判定基于内容，日期只在真写时刷新）。
  nextText = serializeBaseline(plan.next);
  if (nextText === prevText) {
    const counts = {
      written: false,
      lowered: 0,
      pruned: 0,
      accepted: 0,
      refusals: 0,
      historyAdded: 0,
      policyHistoryAdded: 0,
    };
    printUpdateResult(opts, scan, plan.next, counts);
    return;
  }
  writeBaselineAtomic(opts.baseline, nextText, prevText);
  const counts = {
    written: true,
    lowered: plan.counts.lowered,
    pruned: plan.counts.pruned,
    accepted: plan.counts.accepted,
    refusals: 0,
    historyAdded: plan.counts.historyAdded,
    policyHistoryAdded: plan.counts.policyHistoryAdded,
  };
  printUpdateResult(opts, scan, plan.next, counts);
}

function printUpdateResult(opts, scan, next, counts) {
  const grandfathered = Object.keys(next.grandfathered).length;
  if (opts.json) {
    const payload = {
      ok: true,
      policy: policyOf(POLICY),
      metricVersion: POLICY.metricVersion,
      parserVersion: POLICY.parserVersion,
      baselinePath: opts.baseline,
      scanned: scan.scanned,
      skipped: scan.skipped,
      grandfathered,
      counts: { newOverPolicy: 0, grandfatheredGrowth: 0, stale: 0, tightenable: 0 },
      violations: [],
      warnings: [],
      ...counts,
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return;
  }
  if (counts.written) {
    console.log(
      `arch-budget-guard: baseline 已更新（grandfathered ${grandfathered}；下调 ${counts.lowered}；剪除 ${counts.pruned}；` +
        `接受 ${counts.accepted}；历史 +${counts.historyAdded}；policyHistory +${counts.policyHistoryAdded}）`,
    );
  } else {
    console.log(`arch-budget-guard: baseline 无变化（no-op；grandfathered ${grandfathered}）`);
  }
}

// ------------------------------------------------------------------- selftest

function fixtureRoot(temp, name, { mobileFile = true } = {}) {
  const root = join(temp, name);
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'mobile', 'src'), { recursive: true });
  // 生产门禁要求两个根都产出产品文件（防空根假绿）。夹具默认给 mobile/src 放一个
  // 政策内的小文件；只有「空扫描面」用例显式关掉它。
  if (mobileFile) writeFileSync(join(root, 'mobile', 'src', '_fixture.ts'), 'const mobileFixture = 1;\n');
  return root;
}

function writeFixture(base, rel, text) {
  const file = join(base, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function branchSource(n) {
  return `${Array.from({ length: n }, (_, i) => `if (${i}) {}`).join('\n')}\n`;
}

function statementSource(n) {
  return 'x;\n'.repeat(n);
}

function byteSource(n) {
  return `//${'x'.repeat(n)}\n`;
}

function makeBaselineState(grandfathered, opts = {}) {
  const policy = opts.policy ?? policyOf(POLICY);
  const history =
    opts.history ??
    Object.entries(grandfathered)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, m]) => ({
        date: '2026-01-01',
        path,
        action: 'seed',
        from: zeroMetrics(),
        to: metricsOf(m),
        reason: 'selftest seed',
      }));
  return { policy, grandfathered, history, policyHistory: opts.policyHistory ?? [] };
}

function writeBaselineFile(temp, name, state) {
  const path = join(temp, name);
  writeFileSync(path, serializeBaseline(state));
  return path;
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function runGuardChild(args) {
  return spawnSync(process.execPath, [fileURLToPath(import.meta.url), ...args], { encoding: 'utf8' });
}

function combined(res) {
  return `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
}

function cmdSelftest() {
  const temp = mkdtempSync(join(tmpdir(), 'arch-budget-guard-selftest-'));
  const problems = [];
  const notes = [];
  let checks = 0;
  const assert = (cond, message) => {
    checks += 1;
    if (!cond) problems.push(message);
  };
  const assertFileUnchanged = (path, before, label) => {
    const after = existsSync(path) ? readFileSync(path, 'utf8') : '<missing>';
    assert(after === before, `${label}：基线文件被改写（拒绝类操作必须零写入）`);
  };

  try {
    // ---------------------------------------------------------------- A 指标精确性
    const metricCases = [
      ['if (a) {}', 1, 2, 'a.ts'],
      ['if (a) {} else {}', 1, 3, 'a.ts'],
      ['const x = a && b || c ?? d;', 3, 1, 'a.ts'],
      ['const x = a ? b : c;', 1, 1, 'a.ts'],
      ['switch (a) { case 1: break; default: break; }', 2, 3, 'a.ts'],
      ['for (;;) {}', 1, 2, 'a.ts'],
      ['for (const x in y) {}', 1, 2, 'a.ts'],
      ['for (const x of y) {}', 1, 2, 'a.ts'],
      ['while (a) {}', 1, 2, 'a.ts'],
      ['do {} while (a);', 1, 2, 'a.ts'],
      ['try { f(); } catch (e) {}', 1, 2, 'a.ts'],
      ['try {} catch (e) {}', 1, 1, 'a.ts'],
      ['const f = (a) => a + 1;', 0, 1, 'a.ts'],
      // setParentNodes = true 的锚点：函数体 Block 不计语句（否则会误计为 3）。
      ['function f(){ x; }', 0, 2, 'a.ts'],
      ['const A = () => <div>{a ? b : c}{x && y}</div>;', 2, 1, 'a.tsx'],
    ];
    for (const [src, branches, statements, name] of metricCases) {
      const m = analyzeSource(src, name);
      assert(
        m.branches === branches && m.statements === statements,
        `A：${JSON.stringify(src)} 期望 ${branches}/${statements}，实际 ${m.branches}/${m.statements}`,
      );
      assert(m.bytes === Buffer.byteLength(src, 'utf8'), `A：${JSON.stringify(src)} bytes 不一致`);
    }
    const arrow = analyzeSource('const f = (a) => a + 1;', 'a.ts');
    assert(arrow.functions === 1, `A：箭头函数 functions 期望 1，实际 ${arrow.functions}`);
    const parseBroken = analyzeSource('function ( {', 'a.ts');
    assert(parseBroken.parseDiagnostics === 2, `A：坏语法 parseDiagnostics 期望 2，实际 ${parseBroken.parseDiagnostics}`);

    // ---------------------------------------------------------------- B 三指标边界
    assert(inPolicy({ branches: 400, statements: 2000, bytes: 200000 }), 'B：边界值 400/2000/200000 应通过');
    assert(!inPolicy({ branches: 401, statements: 2000, bytes: 200000 }), 'B：branches 401 应失败');
    assert(!inPolicy({ branches: 400, statements: 2001, bytes: 200000 }), 'B：statements 2001 应失败');
    assert(!inPolicy({ branches: 400, statements: 2000, bytes: 200001 }), 'B：bytes 200001 应失败');

    // ---------------------------------------------------------------- C 新增越界
    const rootC = fixtureRoot(temp, 'c');
    writeFixture(rootC, 'src/branches.ts', branchSource(401));
    writeFixture(rootC, 'src/statements.ts', statementSource(2001));
    writeFixture(rootC, 'src/bytes.ts', byteSource(200001));
    const baseC = writeBaselineFile(temp, 'c.json', makeBaselineState({}));
    const resC = runGuardChild(['--root', rootC, '--baseline', baseC]);
    assert(resC.status === 1, `C：三个新增越界文件应 exit 1，实际 ${resC.status}`);
    const textC = combined(resC);
    assert(textC.includes('branches 401 > limit 400'), 'C：branches 新增越界未按 > limit 打印');
    assert(textC.includes('statements 2001 > limit 2000'), 'C：statements 新增越界未按 > limit 打印');
    assert(textC.includes(`bytes ${analyzeSource(byteSource(200001), 'bytes.ts').bytes} > limit 200000`), 'C：bytes 新增越界未按 > limit 打印');

    // ---------------------------------------------------------------- D 祖父增长/收紧
    const rootD = fixtureRoot(temp, 'd');
    const growText = branchSource(402);
    writeFixture(rootD, 'src/grow.ts', growText);
    const grow = analyzeSource(growText, 'grow.ts');
    const baseD = writeBaselineFile(
      temp,
      'd.json',
      makeBaselineState({ 'src/grow.ts': { branches: 401, statements: grow.statements, bytes: 100000 } }),
    );
    const resD = runGuardChild(['--root', rootD, '--baseline', baseD]);
    assert(resD.status === 1, `D：祖父文件 branches 上涨应 exit 1，实际 ${resD.status}`);
    assert(combined(resD).includes('branches 402 > baseline 401'), 'D：祖父增长未打印 > baseline');
    const tightText = branchSource(401);
    writeFixture(rootD, 'src/grow.ts', tightText);
    const tight = analyzeSource(tightText, 'grow.ts');
    const resD2 = runGuardChild(['--root', rootD, '--baseline', baseD]);
    assert(resD2.status === 0, `D：三项均不涨（两项下降）应 exit 0，实际 ${resD2.status}`);
    assert(combined(resD2).includes('可收紧'), 'D：下降未提示「可收紧」');
    const upD = runGuardChild(['--root', rootD, '--baseline', baseD, '--update-baseline']);
    assert(upD.status === 0, `D：自动下调应成功，实际 ${upD.status}`);
    const stateD = readJson(baseD);
    assert(stateD.grandfathered['src/grow.ts'].branches === tight.branches, 'D：下调后投影未更新');
    assert(stateD.history.at(-1)?.action === 'lower', 'D：下调未追加 lower 历史行');

    // D2 M1 核心口径：三项**都在政策内**、只有一项上涨 —— 仍然是棘轮违规，
    // 不能因为「没越界」就放过（否则放宽 policy / 拆小文件后增长会被静默接受）。
    const rootD2 = fixtureRoot(temp, 'd2');
    const inPolicySource = `if (a) {}\n${'x;\n'.repeat(39)}\n`; // 1 分支 / 40 语句，三项都在政策内
    writeFixture(rootD2, 'src/p.ts', inPolicySource);
    const inPolicyGrow = analyzeSource(inPolicySource, 'p.ts');
    const baseD2 = writeBaselineFile(
      temp,
      'd2.json',
      makeBaselineState({
        'src/p.ts': { branches: 1, statements: inPolicyGrow.statements - 1, bytes: inPolicyGrow.bytes },
      }),
    );
    const checkD2 = runGuardChild(['--root', rootD2, '--baseline', baseD2]);
    assert(checkD2.status === 1, `D2：政策内祖父条目 statements +1 应 exit 1，实际 ${checkD2.status}`);
    assert(combined(checkD2).includes('> baseline'), 'D2：政策内增长未按 > baseline 打印');
    const beforeD2 = readFileSync(baseD2, 'utf8');
    const upD2 = runGuardChild(['--root', rootD2, '--baseline', baseD2, '--update-baseline']);
    assert(upD2.status === 1, `D2：政策内增长未接受时 update 应 exit 1，实际 ${upD2.status}`);
    assertFileUnchanged(baseD2, beforeD2, 'D2：政策内增长 update');
    // 放宽 policy 后祖父条目会落入新阈值：此时「上涨」仍然要能被显式接受，
    // 否则 accept 被「未越界」拒绝、plan 又要求 accept，形成死角。
    const upD2ok = runGuardChild([
      '--root', rootD2, '--baseline', baseD2, '--update-baseline', '--accept-regression', 'src/p.ts', '--reason', 'in-policy raise',
    ]);
    assert(upD2ok.status === 0, `D2：政策内上涨的显式接受应成功：${combined(upD2ok)}`);
    const stateD2 = readJson(baseD2);
    assert(stateD2.history.at(-1)?.action === 'accept', 'D2：政策内上涨未追加 accept 行');
    assert('src/p.ts' in stateD2.grandfathered, 'D2：本轮刚接受的上涨不得在同一次 update 里被 prune 掉');

    // ---------------------------------------------------------------- E 政策内通过
    const rootE = fixtureRoot(temp, 'e');
    // 带一个箭头函数：让 --json 的 functionsTotal 有非零真值可断言（修复 2）。
    writeFixture(rootE, 'src/small.ts', 'const x = 1;\nconst f = (a) => a + 1;\n');
    const baseE = writeBaselineFile(temp, 'e.json', makeBaselineState({}));
    const resE = runGuardChild(['--root', rootE, '--baseline', baseE]);
    assert(resE.status === 0, `E：政策内小文件应 exit 0，实际 ${resE.status}`);

    // ---------------------------------------------------------------- F 缺基线 seed
    const rootF = fixtureRoot(temp, 'f');
    writeFixture(rootF, 'src/big.ts', branchSource(401));
    const baseF = join(temp, 'f.json');
    assert(!existsSync(baseF), 'F：夹具基线不应预先存在');
    const fCheck = runGuardChild(['--root', rootF, '--baseline', baseF]);
    assert(fCheck.status === 1, `F：缺基线 check 应 exit 1，实际 ${fCheck.status}`);
    assert(combined(fCheck).includes('--update-baseline'), 'F：缺基线未打印 seed 命令');
    const fNoReason = runGuardChild(['--root', rootF, '--baseline', baseF, '--update-baseline']);
    assert(fNoReason.status === 1, `F：缺 --reason 的 seed 应 exit 1，实际 ${fNoReason.status}`);
    assert(!existsSync(baseF), 'F：缺 --reason 的 seed 不得写盘');
    const fSeed = runGuardChild(['--root', rootF, '--baseline', baseF, '--update-baseline', '--reason', 'selftest seed']);
    assert(fSeed.status === 0, `F：带理由的 seed 应成功：${combined(fSeed)}`);
    const stateF = readJson(baseF);
    assert(Object.keys(stateF.grandfathered).length === 1, 'F：seed 应只收越界文件');
    assert(stateF.history.length === 1 && stateF.history[0].action === 'seed', 'F：seed 未写单条 seed 历史行');
    assert(/^\d{4}-\d{2}-\d{2}$/.test(stateF.history[0].date), 'F：seed 历史行缺少合法日期');
    assert(stateF.history[0].reason === 'selftest seed', 'F：seed 历史行未记录理由');
    assert(samePolicy(stateF.policy, POLICY), 'F：seed policy 必须等于代码 policy');

    // ---------------------------------------------------------------- G 损坏/形状非法
    // 每条反例都断言**触发规则自身的报错文本**（契约 203）：只断言 exit 1 会被
    // 「投影不一致」这类通用错误兜住，删掉 date/reason/action 校验也照样绿。
    // g6/g7 让 history 与 grandfathered 自洽（seed→全零 投影 = 全零 祖父条目），
    // 因此唯一的错误只能来自 date / reason 校验本身。
    const zeroGrand = { 'src/a.ts': { branches: 0, statements: 0, bytes: 0 } };
    const brokenCases = [
      ['g1.json', '{not json', 'JSON 解析失败'],
      ['g2.json', JSON.stringify({ policy: policyOf(POLICY), grandfathered: [], history: [] }), 'grandfathered 必须是对象'],
      [
        'g3.json',
        JSON.stringify({ policy: policyOf(POLICY), grandfathered: { 'src/a.ts': { branches: -1, statements: 1, bytes: 1 } }, history: [] }),
        'grandfathered[src/a.ts] 必须是含三项非负整数',
      ],
      [
        'g4.json',
        JSON.stringify({ policy: policyOf(POLICY), grandfathered: { 'src/a.ts': { branches: 1.5, statements: 1, bytes: 1 } }, history: [] }),
        'grandfathered[src/a.ts] 必须是含三项非负整数',
      ],
      [
        'g5.json',
        JSON.stringify({ policy: policyOf(POLICY), grandfathered: {}, history: [{ date: '2026-01-01', path: 'src/a.ts', from: zeroMetrics(), to: zeroMetrics(), reason: 'x' }] }),
        '非法 action',
      ],
      [
        'g6.json',
        JSON.stringify({
          policy: policyOf(POLICY),
          grandfathered: zeroGrand,
          history: [{ date: '2026-1-1', path: 'src/a.ts', action: 'seed', from: zeroMetrics(), to: zeroMetrics(), reason: 'x' }],
        }),
        'date 必须是 YYYY-MM-DD',
      ],
      [
        'g7.json',
        JSON.stringify({
          policy: policyOf(POLICY),
          grandfathered: zeroGrand,
          history: [{ date: '2026-01-01', path: 'src/a.ts', action: 'seed', from: zeroMetrics(), to: zeroMetrics(), reason: '   ' }],
        }),
        'reason 不能为空',
      ],
      [
        'g8.json',
        JSON.stringify({
          policy: policyOf(POLICY),
          grandfathered: {},
          history: [],
          policyHistory: [{ date: '2026-01-01', from: policyOf(POLICY), to: policyOf(POLICY), reason: 'y'.repeat(MAX_REASON + 1) }],
        }),
        `reason 超过 ${MAX_REASON} 字符`,
      ],
    ];
    for (const [name, text, expected] of brokenCases) {
      const path = join(temp, name);
      writeFileSync(path, text);
      const before = readFileSync(path, 'utf8');
      const res = runGuardChild(['--root', rootE, '--baseline', path]);
      assert(res.status === 1, `G：${name} 应 exit 1，实际 ${res.status}`);
      assert(combined(res).includes(expected), `G：${name} 未报出规则自身错误（期望包含 ${expected}）`);
      assertFileUnchanged(path, before, `G：${name}`);
    }

    // ---------------------------------------------------------------- H policy/版本不一致
    const policyCases = [
      ['h1.json', { ...policyOf(POLICY), maxBranches: 401 }],
      ['h2.json', { ...policyOf(POLICY), metricVersion: 'other-metric' }],
      ['h3.json', { ...policyOf(POLICY), parserVersion: '0.0.0' }],
    ];
    for (const [name, policy] of policyCases) {
      const path = writeBaselineFile(temp, name, makeBaselineState({}, { policy }));
      const before = readFileSync(path, 'utf8');
      const check = runGuardChild(['--root', rootE, '--baseline', path]);
      assert(check.status === 1, `H：${name} check 应 exit 1，实际 ${check.status}`);
      assert(combined(check).includes('policy 不一致'), `H：${name} 未报告 policy 不一致`);
      const update = runGuardChild(['--root', rootE, '--baseline', path, '--update-baseline']);
      assert(update.status === 1, `H：${name} update 应 exit 1，实际 ${update.status}`);
      assertFileUnchanged(path, before, `H：${name}`);
    }
    const h1Text = combined(runGuardChild(['--root', rootE, '--baseline', join(temp, 'h1.json')]));
    assert(h1Text.includes('401') && h1Text.includes('400'), 'H：错误正文未同时列出两侧 policy 的阈值');

    // ---------------------------------------------------------------- I update 拒绝上涨
    const rootI = fixtureRoot(temp, 'i');
    const growI = branchSource(402);
    writeFixture(rootI, 'src/a.ts', growI);
    const metricI = analyzeSource(growI, 'a.ts');
    const baseI = writeBaselineFile(
      temp,
      'i.json',
      makeBaselineState({ 'src/a.ts': { branches: 401, statements: metricI.statements, bytes: 100000 } }),
    );
    const beforeI = readFileSync(baseI, 'utf8');
    const upI = runGuardChild(['--root', rootI, '--baseline', baseI, '--update-baseline']);
    assert(upI.status === 1, `I：未接受的上涨 update 应 exit 1，实际 ${upI.status}`);
    assertFileUnchanged(baseI, beforeI, 'I：拒绝上涨');

    // ---------------------------------------------------------------- J accept 前置条件
    const jNoReason = runGuardChild(['--root', rootI, '--baseline', baseI, '--update-baseline', '--accept-regression', 'src/a.ts']);
    assert(jNoReason.status !== 0, 'J：accept 缺 --reason 应非零退出');
    assertFileUnchanged(baseI, beforeI, 'J：accept 缺理由');
    const jNoUpdate = runGuardChild(['--root', rootI, '--baseline', baseI, '--accept-regression', 'src/a.ts', '--reason', 'x']);
    assert(jNoUpdate.status === 2, `J：accept 不带 update 应 exit 2，实际 ${jNoUpdate.status}`);
    for (const badPath of ['/abs/a.ts', '../a.ts', 'C:/a.ts']) {
      const res = runGuardChild(['--root', rootI, '--baseline', baseI, '--update-baseline', '--accept-regression', badPath, '--reason', 'x']);
      assert(res.status === 1, `J：非法接受路径 ${badPath} 应 exit 1，实际 ${res.status}`);
      assertFileUnchanged(baseI, beforeI, `J：非法接受路径 ${badPath}`);
    }
    assert(normalizePath('src\\a.ts') === 'src/a.ts', 'J：反斜杠路径未归一为 POSIX');

    // ---------------------------------------------------------------- K accept 写历史 + no-op
    const rootK = fixtureRoot(temp, 'k');
    const growK = branchSource(402);
    writeFixture(rootK, 'src/a.ts', growK);
    const metricK = analyzeSource(growK, 'a.ts');
    const baseK = writeBaselineFile(
      temp,
      'k.json',
      makeBaselineState({ 'src/a.ts': { branches: 401, statements: metricK.statements, bytes: 100000 } }),
    );
    const upK = runGuardChild([
      '--root', rootK, '--baseline', baseK, '--update-baseline', '--accept-regression', 'src/a.ts', '--reason', 'approved for test',
    ]);
    assert(upK.status === 0, `K：带理由的 accept 应成功：${combined(upK)}`);
    const stateK = readJson(baseK);
    assert(stateK.grandfathered['src/a.ts'].branches === metricK.branches, 'K：accept 后投影未升到实测值');
    const lastK = stateK.history.at(-1);
    assert(lastK?.action === 'accept', `K：未追加 accept 历史行：${JSON.stringify(lastK)}`);
    assert(lastK?.from?.branches === 401 && lastK?.to?.branches === metricK.branches, 'K：accept 历史行 from/to 不正确');
    assert(lastK?.reason === 'approved for test', 'K：accept 历史行未记录理由');
    const bytesK = readFileSync(baseK, 'utf8');
    const upK2 = runGuardChild(['--root', rootK, '--baseline', baseK, '--update-baseline', '--json']);
    assert(upK2.status === 0, `K：第二次 update 应 exit 0，实际 ${upK2.status}`);
    assert(JSON.parse(upK2.stdout).written === false, 'K：第二次 update 应报告 written:false（no-op）');
    assertFileUnchanged(baseK, bytesK, 'K：no-op');

    // ---------------------------------------------------------------- L 路径归一/键校验
    assert(normalizePath('src\\main\\A.ts') === 'src/main/A.ts', 'L：normalizePath 反斜杠');
    assert(normalizePath('./src/x.ts') === 'src/x.ts', 'L：normalizePath 前导 ./');
    assert(analyzeSource('const x = 1;', 'src\\main\\A.ts').path === 'src/main/A.ts', 'L：analyzeSource 路径未归一');
    assert(isValidBaselineKey('src/foo..bar.ts'), 'L：合法文件名中的 .. 不应被误拒');
    assert(isValidBaselineKey('src/prototype/big.ts'), 'L：嵌套 prototype 段是合法产品路径，不得误杀');
    assert(isValidBaselineKey('mobile/src/constructor/x.ts'), 'L：嵌套 constructor 段是合法产品路径');
    for (const bad of [
      '/abs/x.ts',
      '../x.ts',
      'C:/x.ts',
      'src\\x.ts',
      '__proto__',
      'constructor',
      'prototype',
      'hasOwnProperty',
      'notsrc/x.ts',
      'src//x.ts',
      'src/./x.ts',
      'src/',
      'src/../x.ts',
    ]) {
      assert(!isValidBaselineKey(bad), `L：非法键 ${bad} 未被拒绝`);
    }

    // L2 写/读同口径：含 prototype / __proto__ 段的合法路径必须能 seed 并立刻被
    // 加载器接受（delta 事故形态：写入侧不校验、加载侧拒绝 → 写成功 + 立刻读不回）。
    const rootL2 = fixtureRoot(temp, 'l2');
    writeFixture(rootL2, 'src/prototype/big.ts', branchSource(401));
    writeFixture(rootL2, 'src/__proto__/big.ts', branchSource(401));
    const baseL2 = join(temp, 'l2.json');
    const seedL2 = runGuardChild(['--root', rootL2, '--baseline', baseL2, '--update-baseline', '--reason', 'selftest seed']);
    assert(seedL2.status === 0, `L2：含 prototype 段的合法路径应可 seed：${combined(seedL2)}`);
    const stateL2 = readJson(baseL2);
    assert(Object.hasOwn(stateL2.grandfathered, 'src/__proto__/big.ts'), 'L2：src/__proto__/big.ts 未被 seed');
    const checkL2 = runGuardChild(['--root', rootL2, '--baseline', baseL2]);
    assert(checkL2.status === 0, `L2：seed 后必须可加载（写/读同口径）：${combined(checkL2)}`);

    const planBadDate = planBaselineUpdate({
      entries: [{ path: 'src/a.ts', branches: 402, statements: 10, bytes: 100 }],
      baseline: makeBaselineState({}),
      accepts: ['src/a.ts'],
      reason: 'x',
      date: '2026-99-99',
    });
    assert(
      !planBadDate.ok && planBadDate.errors.join(' ').includes('YYYY-MM-DD'),
      'L：planBaselineUpdate 未拒绝非法日期',
    );

    // ---------------------------------------------------------------- M 失效与可收紧
    const rootM1 = fixtureRoot(temp, 'm1');
    writeFixture(rootM1, 'src/other.ts', 'const x = 1;\n');
    const baseM1 = writeBaselineFile(temp, 'm1.json', makeBaselineState({ 'src/gone.ts': { branches: 500, statements: 500, bytes: 500 } }));
    const checkM1 = runGuardChild(['--root', rootM1, '--baseline', baseM1]);
    assert(checkM1.status === 0, `M：失效只应告警，实际 exit ${checkM1.status}`);
    assert(combined(checkM1).includes('该删了'), 'M：失效未提示「该删了」');
    const upM1 = runGuardChild(['--root', rootM1, '--baseline', baseM1, '--update-baseline']);
    assert(upM1.status === 0, `M：清理失效应成功，实际 ${upM1.status}`);
    const stateM1 = readJson(baseM1);
    assert(!('src/gone.ts' in stateM1.grandfathered), 'M：失效路径未从投影移除');
    assert(stateM1.history.at(-1)?.action === 'prune', 'M：失效清理未追加 prune 行');

    const rootM2 = fixtureRoot(temp, 'm2');
    const tightM2 = branchSource(405);
    writeFixture(rootM2, 'src/t.ts', tightM2);
    const metricM2 = analyzeSource(tightM2, 't.ts');
    const baseM2 = writeBaselineFile(
      temp,
      'm2.json',
      makeBaselineState({ 'src/t.ts': { branches: 412, statements: 900, bytes: 100000 } }),
    );
    const checkM2 = runGuardChild(['--root', rootM2, '--baseline', baseM2]);
    assert(checkM2.status === 0, `M：仍越界但下降应 exit 0，实际 ${checkM2.status}`);
    assert(combined(checkM2).includes('可收紧'), 'M：下降未提示「可收紧」');
    const upM2 = runGuardChild(['--root', rootM2, '--baseline', baseM2, '--update-baseline']);
    assert(upM2.status === 0, `M：下调应成功，实际 ${upM2.status}`);
    assert(readJson(baseM2).grandfathered['src/t.ts'].branches === metricM2.branches, 'M：下调投影不正确');

    // ---------------------------------------------------------------- N 覆盖自陈
    const rootN = fixtureRoot(temp, 'n');
    writeFixture(rootN, 'src/a.ts', 'const a = 1;\n');
    writeFixture(rootN, 'src/b.ts', 'const b = 2;\n');
    writeFixture(rootN, 'src/a.test.ts', 'if (x) {}\n');
    writeFixture(rootN, 'src/b.spec.ts', 'if (x) {}\n');
    writeFixture(rootN, 'src/types.d.ts', 'declare const x: number;\n');
    writeFixture(rootN, 'src/__fixtures__/x.ts', 'if (x) {}\n');
    writeFixture(rootN, 'src/fixtures/y.ts', 'if (x) {}\n');
    writeFixture(rootN, 'src/__fixtures__/blob.bin', 'binary');
    // mobile/src 必须被真实遍历：只在 src 放文件时，「删掉第二个根的 walk」也能全绿。
    writeFixture(rootN, 'mobile/src/m.ts', 'const m = 1;\n');
    const baseN = writeBaselineFile(temp, 'n.json', makeBaselineState({}));
    const resN = runGuardChild(['--root', rootN, '--baseline', baseN]);
    const textN = combined(resN);
    assert(resN.status === 0, `N：覆盖自陈用例应 exit 0，实际 ${resN.status}`);
    assert(textN.includes('扫描 4 个文件'), 'N：未精确打印「扫描 4 个文件」（两个根都必须真的被遍历）');
    assert(textN.includes('跳过 test 1 / spec 1 / d.ts 1 / fixture 2 / symlink 0'), 'N：跳过计数不正确');
    assert(textN.includes(normalizePath(join(rootN, 'src'))), 'N：未打印 src 根路径');
    assert(textN.includes(normalizePath(join(rootN, 'mobile', 'src'))), 'N：未打印 mobile/src 根路径');

    // ---------------------------------------------------------------- N2 .mts/.cts 与声明文件
    // 修复 11 的锚点：把巨物改名成 .mts/.cts 不得躲开门禁；.d.mts/.d.cts 与 .d.ts 同为
    // 声明文件，必须计入 skipped.declarations 而不是产品源码。
    const rootN2 = fixtureRoot(temp, 'n2');
    writeFixture(rootN2, 'src/big.mts', branchSource(401));
    writeFixture(rootN2, 'src/big.cts', branchSource(401));
    writeFixture(rootN2, 'src/types.d.mts', 'declare const t: number;\n');
    writeFixture(rootN2, 'src/types.d.cts', 'declare const u: number;\n');
    const baseN2 = writeBaselineFile(temp, 'n2.json', makeBaselineState({}));
    const resN2 = runGuardChild(['--root', rootN2, '--baseline', baseN2, '--json']);
    assert(resN2.status === 1, `N2：.mts/.cts 越界应 exit 1，实际 ${resN2.status}`);
    let jsonN2 = null;
    try {
      jsonN2 = JSON.parse(resN2.stdout);
    } catch {
      problems.push('N2：--json stdout 不是合法 JSON');
    }
    if (jsonN2) {
      assert(jsonN2.scanned === 3, `N2：扫描数应为 3（big.mts + big.cts + mobile fixture），实际 ${jsonN2.scanned}`);
      assert(jsonN2.skipped.declarations === 2, `N2：.d.mts/.d.cts 应计入 declarations，实际 ${jsonN2.skipped.declarations}`);
      const pathsN2 = jsonN2.violations.map((v) => v.path);
      assert(
        pathsN2.includes('src/big.mts') && pathsN2.includes('src/big.cts'),
        'N2：.mts/.cts 越界未产生违规（改名躲门禁）',
      );
      assert(
        !pathsN2.some((p) => p.endsWith('.d.mts') || p.endsWith('.d.cts')),
        'N2：声明文件不得作为产品源码参与判定',
      );
    }
    const baseN2Seed = join(temp, 'n2-seed.json');
    const seedN2 = runGuardChild(['--root', rootN2, '--baseline', baseN2Seed, '--update-baseline', '--reason', 'selftest seed']);
    assert(seedN2.status === 0, `N2：seed 应成功：${combined(seedN2)}`);
    const stateN2 = seedN2.status === 0 ? readJson(baseN2Seed) : null;
    if (stateN2) {
      assert(
        'src/big.mts' in stateN2.grandfathered && 'src/big.cts' in stateN2.grandfathered,
        'N2：.mts/.cts 越界未进入基线',
      );
      assert(
        !('src/types.d.mts' in stateN2.grandfathered) && !('src/types.d.cts' in stateN2.grandfathered),
        'N2：声明文件进入了基线',
      );
    }

    // ---------------------------------------------------------------- O JSON / report
    const resO = runGuardChild(['--root', rootE, '--baseline', baseE, '--json']);
    assert(resO.status === 0, `O：--json 应 exit 0，实际 ${resO.status}`);
    let jsonO = null;
    try {
      jsonO = JSON.parse(resO.stdout);
    } catch {
      problems.push('O：--json stdout 不是合法 JSON');
    }
    if (jsonO) {
      assert(jsonO.ok === true, 'O：--json ok 应为 true');
      assert(jsonO.policy && jsonO.scanned === 2, 'O：--json 缺少 policy/scanned');
      assert(jsonO.skipped && typeof jsonO.skipped.tests === 'number', 'O：--json 缺少 skipped');
      assert(jsonO.counts && Array.isArray(jsonO.violations), 'O：--json 缺少 counts/violations');
      assert(jsonO.functionsTotal === 1, `O：--json functionsTotal 期望 1，实际 ${jsonO.functionsTotal}`);
    }
    const beforeReport = readFileSync(baseM2, 'utf8');
    const report = runGuardChild(['--root', rootM2, '--baseline', baseM2, '--report']);
    assert(report.status === 0, `O：--report 应 exit 0，实际 ${report.status}`);
    const reportLines = (report.stdout ?? '').split('\n');
    assert(reportLines[0] === 'REPORT ONLY — 不作为门禁', `O：--report 首行不是 REPORT ONLY：${reportLines[0]}`);
    assert(report.stdout.includes('src/t.ts'), 'O：--report 未列出 grandfathered 条目');
    assert(report.stdout.includes('余量榜'), 'O：--report 缺少 headroom 段');
    assertFileUnchanged(baseM2, beforeReport, 'O：--report');

    // ---------------------------------------------------------------- P 扫描 fail-closed
    const rootP = fixtureRoot(temp, 'p');
    writeFixture(rootP, 'src/bad.ts', 'function ( {');
    const baseP = writeBaselineFile(temp, 'p.json', makeBaselineState({}));
    const resP = runGuardChild(['--root', rootP, '--baseline', baseP]);
    assert(resP.status === 1, `P：parse error 应 exit 1，实际 ${resP.status}`);
    assert(combined(resP).includes('解析失败'), 'P：parse error 未明确报告');
    // 坏解析的文件还在磁盘上：只报 parse-error，不得再被当成「失效基线」。
    assert(!combined(resP).includes('该删了'), 'P：parse error 不应同时被判为 stale（文件没有被删）');

    // P2 一个已被祖父的路径被写成坏语法：update/seed 都必须整次拒绝、零写入。
    // （否则 prune 会把「读不出数字」当成「文件没了」，把祖父条目静默剪掉。）
    const rootP3 = fixtureRoot(temp, 'p3');
    const seedP3Text = branchSource(401);
    writeFixture(rootP3, 'src/a.ts', seedP3Text);
    const baseP3 = join(temp, 'p3.json');
    const seedP3 = runGuardChild(['--root', rootP3, '--baseline', baseP3, '--update-baseline', '--reason', 'selftest seed']);
    assert(seedP3.status === 0, `P：坏语法前的 seed 应成功：${combined(seedP3)}`);
    writeFixture(rootP3, 'src/a.ts', 'function ( {');
    const checkP3 = runGuardChild(['--root', rootP3, '--baseline', baseP3]);
    assert(checkP3.status === 1, `P：坏语法的 check 应 exit 1，实际 ${checkP3.status}`);
    assert(combined(checkP3).includes('解析失败'), 'P：坏语法 check 未报解析失败');
    // 同一个文件**还在磁盘上**：绝不能同时被算成「基线路径消失」。
    assert(!combined(checkP3).includes('该删了'), 'P：坏语法不得再叠加 stale（文件没有被删）');
    const beforeP3 = readFileSync(baseP3, 'utf8');
    const upP3 = runGuardChild(['--root', rootP3, '--baseline', baseP3, '--update-baseline', '--reason', 'tidy']);
    assert(upP3.status === 1, `P：坏语法时 update 应 exit 1，实际 ${upP3.status}`);
    assert(combined(upP3).includes('src/a.ts'), 'P：update 拒绝未点名解析失败路径');
    assertFileUnchanged(baseP3, beforeP3, 'P：坏语法 update');
    assert(
      Object.keys(readJson(baseP3).grandfathered).includes('src/a.ts'),
      'P：坏语法 update 不得剪掉祖父条目',
    );

    // 缺基线 + 坏语法 → seed 同样拒绝。
    const rootP4 = fixtureRoot(temp, 'p4');
    writeFixture(rootP4, 'src/bad.ts', 'function ( {');
    const baseP4 = join(temp, 'p4.json');
    const seedP4 = runGuardChild(['--root', rootP4, '--baseline', baseP4, '--update-baseline', '--reason', 'seed']);
    assert(seedP4.status === 1, `P：坏语法时 seed 应 exit 1，实际 ${seedP4.status}`);
    assert(!existsSync(baseP4), 'P：坏语法时 seed 不得写盘');

    const rootP2 = fixtureRoot(temp, 'p2', { mobileFile: false });
    writeFixture(rootP2, 'src/a.test.ts', 'const x = 1;\n');
    const baseP2 = writeBaselineFile(temp, 'p2.json', makeBaselineState({}));
    const resP2 = runGuardChild(['--root', rootP2, '--baseline', baseP2]);
    assert(resP2.status === 1, `P：空扫描面应 exit 1，实际 ${resP2.status}`);
    assert(combined(resP2).includes('拒绝假绿'), 'P：空扫描面未打印拒绝假绿');

    let duplicateThrew = false;
    try {
      assertUniquePaths([{ path: 'a.ts' }, { path: 'a.ts' }]);
    } catch {
      duplicateThrew = true;
    }
    assert(duplicateThrew, 'P：扫描结果重复路径未被拒绝');

    // ---------------------------------------------------------------- Q 缺根
    const q1 = join(temp, 'q1');
    mkdirSync(join(q1, 'src'), { recursive: true });
    writeFixture(q1, 'src/a.ts', 'const x = 1;\n');
    const baseQ = writeBaselineFile(temp, 'q.json', makeBaselineState({}));
    const resQ1 = runGuardChild(['--root', q1, '--baseline', baseQ]);
    assert(resQ1.status === 1, `Q：缺 mobile/src 应 exit 1，实际 ${resQ1.status}`);
    assert(combined(resQ1).includes('mobile/src'), 'Q：未点名缺失的 mobile/src 根');
    const q2 = join(temp, 'q2');
    mkdirSync(join(q2, 'mobile', 'src'), { recursive: true });
    writeFixture(q2, 'mobile/src/a.ts', 'const x = 1;\n');
    const resQ2 = runGuardChild(['--root', q2, '--baseline', baseQ]);
    assert(resQ2.status === 1, `Q：缺 src 应 exit 1，实际 ${resQ2.status}`);
    assert(combined(resQ2).includes(normalizePath(join(q2, 'src'))), 'Q：未点名缺失的 src 根');

    // ---------------------------------------------------------------- R symlink 跳过
    const rootR = fixtureRoot(temp, 'r');
    writeFixture(rootR, 'src/ok.ts', 'const x = 1;\n');
    const symlinkTarget = join(temp, 'r-target.ts');
    writeFileSync(symlinkTarget, branchSource(500));
    let symlinkReady = true;
    try {
      symlinkSync(symlinkTarget, join(rootR, 'src', 'link.ts'));
    } catch {
      symlinkReady = false;
      notes.push('R：当前平台无法创建 symlink，跳过 symlink 夹具');
    }
    if (symlinkReady) {
      const baseR = writeBaselineFile(temp, 'r.json', makeBaselineState({}));
      const resR = runGuardChild(['--root', rootR, '--baseline', baseR, '--json']);
      const jsonR = JSON.parse(resR.stdout);
      assert(resR.status === 0, `R：symlink 不应产生违规，实际 exit ${resR.status}`);
      assert(jsonR.scanned === 2, `R：扫描数应为 2，实际 ${jsonR.scanned}`);
      assert(jsonR.skipped.symlinks === 1, `R：skipped.symlinks 应为 1，实际 ${jsonR.skipped.symlinks}`);
    }

    // ---------------------------------------------------------------- S 参数
    assert(runGuardChild(['--nope']).status === 2, 'S：未知参数应 exit 2');
    assert(runGuardChild(['--root']).status === 2, 'S：缺值参数应 exit 2');
    assert(runGuardChild(['--help']).status === 0, 'S：--help 应 exit 0');
    const relHelp = spawnSync(process.execPath, ['scripts/arch-budget-guard.mjs', '--help'], {
      cwd: PKG_ROOT,
      encoding: 'utf8',
    });
    assert(relHelp.status === 0 && (relHelp.stdout ?? '').includes('用法'), 'S：相对路径 spawn 的 isMain 守卫失效');
    // 修复 7 的核心：经 symlink 调用时 argv[1] 是链接路径、import.meta.url 是真实路径，
    // isMain 必须 realpath 两侧后再比；直接字符串比较会静默 exit 0（0 字节输出）。
    const linkGuard = join(temp, 'arch-budget-guard-link.mjs');
    let linkGuardReady = true;
    try {
      symlinkSync(fileURLToPath(import.meta.url), linkGuard);
    } catch {
      linkGuardReady = false;
      notes.push('S：当前平台无法创建 symlink，跳过 symlink isMain 用例');
    }
    if (linkGuardReady) {
      const linkHelp = spawnSync(process.execPath, [linkGuard, '--help'], { encoding: 'utf8' });
      assert(linkHelp.status === 0, `S：经 symlink 调用应 exit 0，实际 ${linkHelp.status}`);
      assert((linkHelp.stdout ?? '').includes('用法'), 'S：经 symlink 调用 isMain 守卫失效（静默无输出）');
    }

    // ---------------------------------------------------------------- T 读失败
    let readFailureOk = false;
    try {
      scanRoot({
        root: rootE,
        readFile: () => {
          const err = new Error('permission denied');
          err.code = 'EACCES';
          throw err;
        },
      });
    } catch (err) {
      readFailureOk = err.message.includes('src/small.ts') && err.message.includes('EACCES');
    }
    assert(readFailureOk, 'T：注入的 EACCES 未点名路径并失败');
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const rootT = fixtureRoot(temp, 't');
      const locked = join(rootT, 'src', 'locked.ts');
      writeFixture(rootT, 'src/locked.ts', 'const x = 1;\n');
      const baseT = writeBaselineFile(temp, 't.json', makeBaselineState({}));
      chmodSync(locked, 0o000);
      try {
        const resT = runGuardChild(['--root', rootT, '--baseline', baseT]);
        assert(resT.status === 1, `T：chmod 000 文件应 exit 1，实际 ${resT.status}`);
        assert(combined(resT).includes('src/locked.ts'), 'T：读失败未点名路径');
      } finally {
        chmodSync(locked, 0o644);
      }
    } else {
      notes.push('T：chmod 000 的 CLI 用例在 win32/root 下跳过（in-process 注入已覆盖）');
    }

    // ---------------------------------------------------------------- U tmp 清理
    assert(!readdirSync(dirname(baseK)).some((n) => n.includes('.tmp-')), 'U：成功 update 后残留 tmp 文件');
    assert(!readdirSync(dirname(baseI)).some((n) => n.includes('.tmp-')), 'U：拒绝 update 后残留 tmp 文件');

    // ---------------------------------------------------------------- V 混合接受整体拒绝
    const rootV = fixtureRoot(temp, 'v');
    const va = branchSource(402);
    const vb = branchSource(410);
    writeFixture(rootV, 'src/a.ts', va);
    writeFixture(rootV, 'src/b.ts', vb);
    const ma = analyzeSource(va, 'a.ts');
    const mb = analyzeSource(vb, 'b.ts');
    const baseV = writeBaselineFile(
      temp,
      'v.json',
      makeBaselineState({
        'src/a.ts': { branches: 401, statements: ma.statements, bytes: 100000 },
        'src/b.ts': { branches: 408, statements: mb.statements, bytes: 100000 },
      }),
    );
    const beforeV = readFileSync(baseV, 'utf8');
    const upV = runGuardChild(['--root', rootV, '--baseline', baseV, '--update-baseline', '--accept-regression', 'src/a.ts', '--reason', 'only a']);
    assert(upV.status === 1, `V：一条未接受上涨应整体拒绝，实际 ${upV.status}`);
    assertFileUnchanged(baseV, beforeV, 'V：混合接受');

    // ---------------------------------------------------------------- W 历史篡改
    const rootW = fixtureRoot(temp, 'w');
    const wText = branchSource(401);
    writeFixture(rootW, 'src/w.ts', wText);
    const wMetric = analyzeSource(wText, 'w.ts');
    const wEntry = { branches: wMetric.branches, statements: wMetric.statements, bytes: wMetric.bytes };
    const seedToEntry = (to) => [
      { date: '2026-01-01', path: 'src/w.ts', action: 'seed', from: zeroMetrics(), to, reason: 'selftest seed' },
    ];
    const wCases = [
      [
        'w-raise.json',
        makeBaselineState({ 'src/w.ts': { ...wEntry, branches: wEntry.branches + 1 } }, { history: seedToEntry(wEntry) }),
      ],
      [
        'w-lower.json',
        makeBaselineState({ 'src/w.ts': { ...wEntry, branches: wEntry.branches - 1 } }, { history: seedToEntry(wEntry) }),
      ],
      [
        'w-chain.json',
        makeBaselineState(
          { 'src/w.ts': wEntry },
          {
            history: [
              ...seedToEntry(wEntry),
              {
                date: '2026-01-02',
                path: 'src/w.ts',
                action: 'lower',
                from: { ...wEntry, branches: wEntry.branches - 2 },
                to: wEntry,
                reason: 'bad chain',
              },
            ],
          },
        ),
      ],
      [
        'w-prune.json',
        makeBaselineState(
          { 'src/w.ts': wEntry },
          {
            history: [
              ...seedToEntry(wEntry),
              { date: '2026-01-02', path: 'src/w.ts', action: 'prune', from: wEntry, to: zeroMetrics(), reason: 'prune' },
            ],
          },
        ),
      ],
    ];
    for (const [name, state] of wCases) {
      const path = writeBaselineFile(temp, name, state);
      const res = runGuardChild(['--root', rootW, '--baseline', path]);
      assert(res.status === 1, `W：${name} 历史/投影不一致应 exit 1，实际 ${res.status}`);
    }

    // ---------------------------------------------------------------- X policy 变更
    const oldPolicy = { ...policyOf(POLICY), maxBranches: 500 };
    const baseX = writeBaselineFile(temp, 'x.json', makeBaselineState({}, { policy: oldPolicy }));
    const checkX = runGuardChild(['--root', rootE, '--baseline', baseX]);
    assert(checkX.status === 1, `X：policy 不一致 check 应 exit 1，实际 ${checkX.status}`);
    const upX = runGuardChild(['--root', rootE, '--baseline', baseX, '--update-baseline']);
    assert(upX.status === 1, `X：policy 不一致 update 应 exit 1，实际 ${upX.status}`);
    const beforeX = readFileSync(baseX, 'utf8');
    const noReasonX = runGuardChild(['--root', rootE, '--baseline', baseX, '--update-baseline', '--accept-policy-change']);
    assert(noReasonX.status === 1, `X：policy 变更缺理由应 exit 1，实际 ${noReasonX.status}`);
    assertFileUnchanged(baseX, beforeX, 'X：policy 变更缺理由');
    const okX = runGuardChild([
      '--root', rootE, '--baseline', baseX, '--update-baseline', '--accept-policy-change', '--reason', 'policy 500 -> 400',
    ]);
    assert(okX.status === 0, `X：带理由的 policy 变更应成功：${combined(okX)}`);
    const stateX = readJson(baseX);
    assert(samePolicy(stateX.policy, POLICY), 'X：policy 未同步到代码常量');
    assert(stateX.policyHistory.length === 1, 'X：未追加 policyHistory 行');
    assert(stateX.policyHistory[0].from.maxBranches === 500 && stateX.policyHistory[0].to.maxBranches === 400, 'X：policyHistory from/to 不正确');
    assert(stateX.policyHistory[0].reason === 'policy 500 -> 400', 'X：policyHistory 未记录理由');
    const checkX2 = runGuardChild(['--root', rootE, '--baseline', baseX]);
    assert(checkX2.status === 0, `X：policy 同步后 check 应 exit 0，实际 ${checkX2.status}`);

    // ---------------------------------------------------------------- Y 并发写
    const yPath = join(temp, 'y.json');
    writeFileSync(yPath, 'A');
    writeFileSync(yPath, 'C'); // 模拟加载后第三方写入
    let concurrentThrew = false;
    try {
      writeBaselineAtomic(yPath, 'B', 'A');
    } catch {
      concurrentThrew = true;
    }
    assert(concurrentThrew, 'Y：加载后文件被改写仍未拒绝写入');
    assert(readFileSync(yPath, 'utf8') === 'C', 'Y：并发拒绝后第三方内容被覆盖');
    assert(!readdirSync(temp).some((n) => n.startsWith('y.json.tmp-')), 'Y：并发拒绝后残留 tmp 文件');

    // ---------------------------------------------------------------- Z 版本漂移
    for (const [name, policy] of [
      ['z-metric.json', { ...policyOf(POLICY), metricVersion: 'drifted' }],
      ['z-parser.json', { ...policyOf(POLICY), parserVersion: '0.0.0' }],
    ]) {
      const path = writeBaselineFile(temp, name, makeBaselineState({}, { policy }));
      const res = runGuardChild(['--root', rootE, '--baseline', path]);
      assert(res.status === 1, `Z：${name} check 应 exit 1，实际 ${res.status}`);
      const text = combined(res);
      assert(text.includes('metricVersion') || text.includes('parserVersion'), `Z：${name} 未点名版本不一致`);
      assert(text.includes('--accept-policy-change'), `Z：${name} 未提示 policy 变更通道`);
    }

    // ---------------------------------------------------------------- AA 超长理由拒绝
    // 理由会原样写进 history / policyHistory。写盘前不校验长度 → 写成功、下次 check 立刻非法
    // （「自己写出的基线自己读不回」是最坏的假绿）。三条写入通道都要在**写前**拒绝。
    const longReason = 'x'.repeat(MAX_REASON + 1);

    const rootAA = fixtureRoot(temp, 'aa');
    writeFixture(rootAA, 'src/big.ts', branchSource(401));
    const baseAA = join(temp, 'aa.json');
    const seedLong = runGuardChild(['--root', rootAA, '--baseline', baseAA, '--update-baseline', '--reason', longReason]);
    assert(seedLong.status === 1, `AA：超长理由的 seed 应 exit 1，实际 ${seedLong.status}`);
    assert(!existsSync(baseAA), 'AA：超长理由的 seed 不得写盘');

    const seedExact = runGuardChild([
      '--root', rootAA, '--baseline', baseAA, '--update-baseline', '--reason', 'y'.repeat(MAX_REASON),
    ]);
    assert(seedExact.status === 0, `AA：恰好 ${MAX_REASON} 字符的理由应可写：${combined(seedExact)}`);
    const stateAA = readJson(baseAA);
    assert(stateAA.history[0].reason.length === MAX_REASON, 'AA：边界长度的理由写入后被改写');
    const checkAA = runGuardChild(['--root', rootAA, '--baseline', baseAA]);
    assert(checkAA.status === 0, `AA：边界长度理由写出的基线必须自身可加载，实际 ${checkAA.status}`);

    const rootAA2 = fixtureRoot(temp, 'aa2');
    writeFixture(rootAA2, 'src/a.ts', branchSource(402));
    const metricAA2 = analyzeSource(branchSource(402), 'a.ts');
    const baseAA2 = writeBaselineFile(
      temp,
      'aa2.json',
      makeBaselineState({ 'src/a.ts': { branches: 401, statements: metricAA2.statements, bytes: 100000 } }),
    );
    const beforeAA2 = readFileSync(baseAA2, 'utf8');
    const acceptLong = runGuardChild([
      '--root', rootAA2, '--baseline', baseAA2, '--update-baseline', '--accept-regression', 'src/a.ts', '--reason', longReason,
    ]);
    assert(acceptLong.status === 1, `AA：超长理由的 accept 应 exit 1，实际 ${acceptLong.status}`);
    assertFileUnchanged(baseAA2, beforeAA2, 'AA：超长理由的 accept');

    const oldPolicyAA = { ...policyOf(POLICY), maxBranches: 500 };
    const baseAA3 = writeBaselineFile(temp, 'aa3.json', makeBaselineState({}, { policy: oldPolicyAA }));
    const beforeAA3 = readFileSync(baseAA3, 'utf8');
    const policyLong = runGuardChild([
      '--root', rootE, '--baseline', baseAA3, '--update-baseline', '--accept-policy-change', '--reason', longReason,
    ]);
    assert(policyLong.status === 1, `AA：超长理由的 policy 变更应 exit 1，实际 ${policyLong.status}`);
    assertFileUnchanged(baseAA3, beforeAA3, 'AA：超长理由的 policy 变更');

    // ---------------------------------------------------------------- AB policy 锚点与链式账本
    // M2 的加载侧兜底：只有 CLI 写入通道留痕是不够的 —— 同时手改代码阈值与基线 policy
    // （policyHistory 留空）必须可判，否则「一次性放水」完全无痕。
    const baseAB1 = writeBaselineFile(temp, 'ab1.json', makeBaselineState({}, { policy: oldPolicy }));
    const ab1Raw = readJson(baseAB1);
    assert(samePolicy(ab1Raw.initialPolicy, oldPolicy), 'AB：写入路径必须落 initialPolicy 初始锚点');
    const ab1Tampered = { ...ab1Raw, policy: policyOf(POLICY) };
    const ab1Path = join(temp, 'ab1-tampered.json');
    writeFileSync(ab1Path, JSON.stringify(ab1Tampered));
    const ab1 = runGuardChild(['--root', rootE, '--baseline', ab1Path]);
    assert(ab1.status === 1, `AB：手改 policy 且不留记录应 exit 1，实际 ${ab1.status}`);
    assert(combined(ab1).includes('锚点'), 'AB：未点名初始 policy 锚点不一致');
    const ab2Raw = { ...readJson(baseE) };
    delete ab2Raw.initialPolicy;
    const ab2Path = join(temp, 'ab2.json');
    writeFileSync(ab2Path, JSON.stringify(ab2Raw));
    const ab2 = runGuardChild(['--root', rootE, '--baseline', ab2Path]);
    assert(ab2.status === 1, `AB：缺 initialPolicy 应 exit 1，实际 ${ab2.status}`);
    assert(combined(ab2).includes('缺失或形状非法'), 'AB：缺锚点未按「initialPolicy 缺失或形状非法」报告');
    const policyRow = (from, to, reason) => ({ date: '2026-01-02', from: policyOf(from), to: policyOf(to), reason });
    const abBrokenFrom = {
      ...ab1Raw,
      policy: policyOf(POLICY),
      policyHistory: [policyRow({ ...oldPolicy, maxBranches: 450 }, POLICY, 'broken chain')],
    };
    const ab3Path = join(temp, 'ab3.json');
    writeFileSync(ab3Path, JSON.stringify(abBrokenFrom));
    const ab3 = runGuardChild(['--root', rootE, '--baseline', ab3Path]);
    assert(ab3.status === 1, `AB：policyHistory 首行不接锚点应 exit 1，实际 ${ab3.status}`);
    assert(combined(ab3).includes('initialPolicy'), 'AB：链式断裂未点名初始锚点');
    const abBadTail = {
      ...ab1Raw,
      policy: policyOf(POLICY),
      policyHistory: [policyRow(oldPolicy, { ...oldPolicy, maxBranches: 450 }, 'bad tail')],
    };
    const ab4Path = join(temp, 'ab4.json');
    writeFileSync(ab4Path, JSON.stringify(abBadTail));
    const ab4 = runGuardChild(['--root', rootE, '--baseline', ab4Path]);
    assert(ab4.status === 1, `AB：policyHistory 末行 to 与 policy 不一致应 exit 1，实际 ${ab4.status}`);
    assert(combined(ab4).includes('末行'), 'AB：末行不一致未按规则自身文案报告');
    const abValid = { ...ab1Raw, policy: policyOf(POLICY), policyHistory: [policyRow(oldPolicy, POLICY, 'policy 500 -> 400')] };
    const ab5Path = join(temp, 'ab5.json');
    writeFileSync(ab5Path, JSON.stringify(abValid));
    const ab5 = runGuardChild(['--root', rootE, '--baseline', ab5Path]);
    assert(ab5.status === 0, `AB：锚点 + 合法链应 exit 0，实际 ${ab5.status}：${combined(ab5)}`);

    // AC：纯低耦合解码器（*WireDecoder.ts）branches 豁免与 fail-closed AST 守卫
    const emptyBase = writeBaselineFile(temp, 'ac-empty.json', makeBaselineState({}));
    const rootAC = join(temp, 'root-ac');
    mkdirSync(join(rootAC, 'src', 'main', 'engine', 'demo'), { recursive: true });
    mkdirSync(join(rootAC, 'mobile', 'src'), { recursive: true });
    writeFileSync(join(rootAC, 'mobile', 'src', 'm.ts'), 'export const m = 1;\n');
    const manyBranches = (count) =>
      `export function decodeFrame(n: number): number {\n  switch (n) {\n${Array.from({ length: count }, (_, i) => `    case ${i}: return ${i};`).join('\n')}\n    default: return -1;\n  }\n}\n`;

    // AC1 positive：纯 decoder（>400 branches，<=2000 statements，<=200KB）放行
    writeFileSync(
      join(rootAC, 'src', 'main', 'engine', 'demo', 'demoWireDecoder.ts'),
      `import type { EngineEvent } from '@shared/types';\nexport type _Unused = EngineEvent;\n${manyBranches(405)}`,
    );
    assert(
      analyzeSource(readFileSync(join(rootAC, 'src', 'main', 'engine', 'demo', 'demoWireDecoder.ts'), 'utf8'), 'src/main/engine/demo/demoWireDecoder.ts').branches > POLICY.maxBranches,
      'AC1：夹具自身必须真实超过 maxBranches 阈值',
    );
    const ac1 = runGuardChild(['--root', rootAC, '--baseline', emptyBase]);
    assert(ac1.status === 0, `AC1：纯解码器应豁免 branches 放行，实际 ${ac1.status}：${combined(ac1)}`);

    // AC2 negative：含副作用 import 的 *WireDecoder.ts 拒绝豁免
    writeFileSync(
      join(rootAC, 'src', 'main', 'engine', 'demo', 'impureWireDecoder.ts'),
      `import { spawn } from 'node:child_process';\nvoid spawn;\n${manyBranches(405)}`,
    );
    const ac2 = runGuardChild(['--root', rootAC, '--baseline', emptyBase]);
    assert(ac2.status === 1, `AC2：含 child_process 的解码器不得豁免，实际 ${ac2.status}`);
    assert(combined(ac2).includes('decoder 豁免被拒'), `AC2：未打印解码器拒绝原因：${combined(ac2)}`);
    rmSync(join(rootAC, 'src', 'main', 'engine', 'demo', 'impureWireDecoder.ts'));

    // AC3 negative：非解码器命名路径 helper.ts 不得豁免
    writeFileSync(join(rootAC, 'src', 'main', 'engine', 'demo', 'helper.ts'), manyBranches(405));
    const ac3 = runGuardChild(['--root', rootAC, '--baseline', emptyBase]);
    assert(ac3.status === 1, `AC3：普通 helper 不得享有解码器豁免，实际 ${ac3.status}`);
    rmSync(join(rootAC, 'src', 'main', 'engine', 'demo', 'helper.ts'));

    // AC4 negative：纯解码器声明顶层可变 state (let) 拒绝豁免
    writeFileSync(
      join(rootAC, 'src', 'main', 'engine', 'demo', 'statefulWireDecoder.ts'),
      `let counter = 0;\nexport function bump() { counter += 1; }\n${manyBranches(405)}`,
    );
    const ac4 = runGuardChild(['--root', rootAC, '--baseline', emptyBase]);
    assert(ac4.status === 1, `AC4：含顶层 let 的解码器不得豁免，实际 ${ac4.status}`);
    rmSync(join(rootAC, 'src', 'main', 'engine', 'demo', 'statefulWireDecoder.ts'));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }

  if (problems.length) {
    console.error(`arch-budget-guard --selftest 失败（${problems.length} / ${checks} 项）：`);
    for (const p of problems) console.error(`  ✗ ${p}`);
    if (notes.length) for (const n of notes) console.error(`  · ${n}`);
    // 同样用 exitCode：错误正文可能较长，立即 exit 会截断管道输出。
    process.exitCode = 1;
    return;
  }
  for (const n of notes) console.log(`  · ${n}`);
  console.log(
    `arch-budget-guard --selftest 通过：${checks} 项正/反例判据符合预期（指标精确性、三指标边界、新增越界、祖父增长/收紧、seed、损坏基线、policy/版本校验、policy 锚点与链式账本、accept 前置与历史、路径归一、失效清理、覆盖自陈、JSON/report、缺根/symlink/参数/读失败/tmp/混合拒绝/历史篡改/并发写）。`,
  );
}

// ----------------------------------------------------------------------- main

function isMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    // 经符号链接调用时 argv[1] 是链接路径、import.meta.url 是真实路径；两侧都取
    // realpath 再比，避免「带参数却静默 exit 0」的假绿形态。
    const entryHref = pathToFileURL(realpathSync(resolve(entry))).href;
    const selfHref = pathToFileURL(realpathSync(fileURLToPath(import.meta.url))).href;
    return entryHref === selfHref;
  } catch {
    return false;
  }
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`arch-budget-guard: ${err.message}\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (opts.help) {
    console.log(USAGE);
    process.exitCode = 0;
    return;
  }
  try {
    if (opts.selftest) {
      cmdSelftest();
    } else if (opts.acceptRegressions.length && !opts.updateBaseline) {
      throw new UsageError('--accept-regression 必须与 --update-baseline 同用');
    } else if (opts.acceptPolicyChange && !opts.updateBaseline) {
      throw new UsageError('--accept-policy-change 必须与 --update-baseline 同用');
    } else if (opts.updateBaseline) {
      cmdUpdate(opts);
    } else if (opts.report) {
      cmdReport(opts);
    } else {
      cmdCheck(opts);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`arch-budget-guard: ${err.message}\n${USAGE}`);
      process.exitCode = 2;
      return;
    }
    console.error(`arch-budget-guard: ${err.message}`);
    process.exitCode = 1;
  }
}

// exitCode + 自然退出（而不是 process.exit）：stdout/stderr 接管道时是异步写，
// 立即 exit 会截断大载荷（--json / selftest 失败清单）。
if (isMain()) main();
