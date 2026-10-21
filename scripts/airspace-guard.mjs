#!/usr/bin/env node
/**
 * airspace-guard — 桌面浮层 airspace 静态守卫（契约 445）。
 *
 * 背景：dock「网页」tab 是主进程 WebContentsView，恒在所有 HTML 之上。历史上
 * 每个全屏浮层/锚定菜单都要回 WebBrowserPanel 改一次逐信号隐藏链（12 项 OR），
 * 漏一处就是「弹窗被网页盖住、看不到也点不到」。统一底座（OverlaySurface /
 * PopoverSurface / ColumnOverlay）把登记自动化后，剩下的风险是**新代码继续裸写**
 * 全屏 fixed 层或 body portal，绕过底座、不登记 airspace。
 *
 * 本守卫就是这条边界的棘轮：
 *   Rule A `fixed-inset0`：JSX 元素的静态 className 同时含 `fixed` 与 `inset-0`
 *     即违规（元素显式声明 `data-airspace-safe="<理由>"` 可豁免）。
 *   Rule B `portal-document-body`：`createPortal(..., document.body)` 即违规
 *     （第一个参数子树内含 `data-airspace-safe="<理由>"` 可豁免）。
 *
 * 扫描面：`src/renderer/src/**\/*.tsx`，排除 `*.test.tsx` / `*.spec.tsx` 与
 * `popup/**`（独立 BrowserWindow 文档，没有聊天 dock，未来浮层也不该被塞进
 * 会话列原语）。`App.tsx` 在扫描面内（启动蒙层用 safe 标注，不是 allowlist）。
 *
 * 豁免只有两处：
 *   1. `scripts/airspace-allowlist.json` —— 仅允许浮层原语 owner 文件；
 *   2. 元素级 `data-airspace-safe="<理由>"` —— 供「物理上够不到 dock」的浮层
 *      就地声明，理由必填。
 *
 * 基线 `scripts/airspace-baseline.json` 是**限时债务**，不是第二套实现：
 *   - 基线按「签名 → 出现次数」的多重集记录（entry.count）。Rule A 的签名只含
 *     className 文本，同文件复制粘贴同款遮罩会撞签名；若只按签名集合放行，
 *     复制既有 backdrop 就能静默绕过棘轮，因此逐处计数是判据的一部分。
 *   - 默认模式：基线内签名按其 count 放行；超出 count 的新出现 exit 1；
 *     基线里失效或次数下降的条目只告警。
 *   - `--update-baseline`：删除失效条目永远允许；**新增（新签名或次数上升）必须**
 *     `--allow-add --reason "<理由>"`，并写入带日期的 history 记录。
 *   - `--check-allowlist`：allowlist 条目声明的规则一条都没命中 → exit 1
 *     （失效豁免必须删掉，否则守卫会被越养越瞎）。
 *   - `--selftest`：合成正/反例，逐条证明守卫真会红（契约 205①），覆盖
 *     App.tsx 根级反例、popup/test 排除、棘轮拒绝/接受与 allowlist 失效。
 *
 * 已知盲区（如实声明）：className 完全来自运行期变量（如 `className={cls}`）
 * 时静态分析看不见；这类写法请用 `data-airspace-safe` 或改成可静态求值的形态。
 *
 * 零新增依赖（复用 devDep 的 typescript）。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import ts from 'typescript';

const PKG_ROOT = join(import.meta.dirname, '..');
const DEFAULT_ROOT = join(PKG_ROOT, 'src', 'renderer', 'src');
const DEFAULT_ALLOWLIST = join(PKG_ROOT, 'scripts', 'airspace-allowlist.json');
const DEFAULT_BASELINE = join(PKG_ROOT, 'scripts', 'airspace-baseline.json');
const SAFE_ATTR = 'data-airspace-safe';
const RULE_A = 'A';
const RULE_B = 'B';

// ------------------------------------------------------------------ utilities

function normalizeText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

function normalizePath(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '');
}

function relFromBase(base, file) {
  return normalizePath(relative(base, file));
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

/** 基线条目的复核日期：默认一个月后（限时债务，到期复核）。 */
function defaultReviewBy() {
  return new Date(Date.now() + 31 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

function walk(dir, acc) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return acc;
  }
  for (const name of entries) {
    if (name === 'node_modules' || name === 'dist' || name === 'out') continue;
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) walk(full, acc);
    else if (name.endsWith('.tsx')) acc.push(full);
  }
  return acc;
}

// ------------------------------------------------------------ AST extraction

function staticString(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isJsxExpression(node)) return staticString(node.expression);
  if (ts.isParenthesizedExpression(node)) return staticString(node.expression);
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      if (!ts.isNoSubstitutionTemplateLiteral(span.literal)) return null;
      out += span.literal.text;
    }
    return out;
  }
  return null;
}

/** 收集 className 里可静态求值的文本（字符串 / 模板 quasis / 条件与逻辑分支）。 */
function collectClassText(node, out) {
  if (!node) return;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    out.push(node.text);
    return;
  }
  if (ts.isTemplateExpression(node)) {
    out.push(node.head.text);
    for (const span of node.templateSpans) {
      out.push(span.literal.text);
      collectClassText(span.expression, out);
    }
    return;
  }
  if (ts.isJsxExpression(node)) {
    collectClassText(node.expression, out);
    return;
  }
  if (ts.isParenthesizedExpression(node)) {
    collectClassText(node.expression, out);
    return;
  }
  if (ts.isConditionalExpression(node)) {
    collectClassText(node.condition, out);
    collectClassText(node.whenTrue, out);
    collectClassText(node.whenFalse, out);
    return;
  }
  if (ts.isBinaryExpression(node)) {
    collectClassText(node.left, out);
    collectClassText(node.right, out);
    return;
  }
  if (ts.isPrefixUnaryExpression(node)) {
    collectClassText(node.operand, out);
    return;
  }
  // 其余表达式（调用/数组/对象）只在**不进入嵌套 JSX**的前提下继续找字符串字面量；
  // 嵌套元素的 className 归它自己，父元素不得继承（否则会重复报、也会误报）。
  ts.forEachChild(node, (child) => {
    if (ts.isJsxElement(child) || ts.isJsxSelfClosingElement(child) || ts.isJsxFragment(child)) return;
    collectClassText(child, out);
  });
}

function attributesOf(node) {
  if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) return node.attributes.properties;
  return [];
}

function attrName(attr) {
  return ts.isJsxAttribute(attr) && ts.isIdentifier(attr.name) ? attr.name.text : null;
}

/** 元素上的 data-airspace-safe 理由（非空才算豁免）。 */
function safeReasonOf(node) {
  for (const attr of attributesOf(node)) {
    if (attrName(attr) !== SAFE_ATTR) continue;
    const text = staticString(attr.initializer);
    const reason = text === null ? '' : text.trim();
    if (reason) return reason;
  }
  return null;
}

function classTextOf(node) {
  for (const attr of attributesOf(node)) {
    if (attrName(attr) !== 'className') continue;
    const parts = [];
    collectClassText(attr.initializer, parts);
    return parts.join(' ');
  }
  return '';
}

/** 子树里是否有带非空 data-airspace-safe 的 JSX 元素（Rule B 豁免判据）。 */
function subtreeHasSafeAttr(node) {
  let found = false;
  const visit = (n) => {
    if (found) return;
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      if (safeReasonOf(n)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

function lineOf(node, sf) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function snippetOf(node, sf, max = 180) {
  const text = normalizeText(node.getText(sf));
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function violation(file, rule, text, node, sf) {
  const normalized = normalizeText(text);
  const signature =
    rule === RULE_A
      ? `${file}|${RULE_A}|${normalized}`
      : // portal 的第一个参数可能是整棵对话框子树；用「前缀 + 全文哈希」保证
        // 行号漂移下稳定，同时避免两条不同 portal 撞同一签名。
        `${file}|${RULE_B}|${normalized.slice(0, 120)}#${sha256(normalized).slice(0, 10)}`;
  return {
    file,
    rule,
    signature,
    line: lineOf(node, sf),
    snippet: snippetOf(node, sf),
    text: normalized,
  };
}

/**
 * 按签名分组（多重集）。同签名的多处出现必须逐处保留，否则「复制粘贴既有
 * backdrop」会撞签名并被集合式基线静默放行。组内按 file/line 排序，保证
 * 「第 N 处之后算新增」的判据可复现。
 */
function groupViolations(violations) {
  const map = new Map();
  for (const v of violations) {
    const list = map.get(v.signature);
    if (list) list.push(v);
    else map.set(v.signature, [v]);
  }
  for (const list of map.values()) {
    list.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  }
  return map;
}

/**
 * 扫一段源码，返回全部违规（不做 allowlist / baseline 过滤）。
 * 导出给 `--selftest` 与 vitest 单测共用。
 */
export function scanSource(text, fileName = 'fixture.tsx', scriptKind = ts.ScriptKind.TSX) {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, scriptKind);
  const violations = [];
  const visit = (node) => {
    // Rule A：固定全屏 JSX。
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      if (!safeReasonOf(node)) {
        const classes = classTextOf(node);
        if (/\bfixed\b/.test(classes) && /\binset-0\b/.test(classes)) {
          violations.push(violation(fileName, RULE_A, classes, node, sf));
        }
      }
    }
    // Rule B：portal 到 document.body。
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isCreatePortal =
        (ts.isIdentifier(callee) && callee.text === 'createPortal') ||
        (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.name) && callee.name.text === 'createPortal');
      if (isCreatePortal && node.arguments.length >= 2) {
        const targetText = normalizeText(node.arguments[1].getText(sf));
        if (targetText.includes('document.body') && !subtreeHasSafeAttr(node.arguments[0])) {
          violations.push(violation(fileName, RULE_B, node.arguments[0].getText(sf), node, sf));
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return violations;
}

// ------------------------------------------------------------------- scanning

export function loadAllowlist(path = DEFAULT_ALLOWLIST) {
  if (!existsSync(path)) return [];
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`allowlist 解析失败 ${path}: ${err.message}`);
  }
  const entries = Array.isArray(raw) ? raw : Array.isArray(raw?.entries) ? raw.entries : [];
  return entries.map((entry, i) => {
    const file = normalizePath(entry?.file);
    if (!file) throw new Error(`allowlist 第 ${i + 1} 条缺少 file`);
    const rules = Array.isArray(entry.rules) ? entry.rules : Array.isArray(entry.expectRules) ? entry.expectRules : [RULE_A, RULE_B];
    return {
      file,
      rules: [...new Set(rules.filter((r) => r === RULE_A || r === RULE_B))],
      reason: normalizeText(entry.reason),
    };
  });
}

export function loadBaseline(path = DEFAULT_BASELINE) {
  if (!existsSync(path)) return { version: 1, entries: [], history: [] };
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new Error(`baseline 解析失败 ${path}: ${err.message}`);
  }
  return {
    version: raw?.version ?? 1,
    // 旧基线没有 count 字段：按 1 处兼容读取（棘轮判据仍成立）。
    entries: (Array.isArray(raw?.entries) ? raw.entries : []).map((entry) => {
      const count = Number(entry?.count);
      return { ...entry, count: Number.isInteger(count) && count > 0 ? count : 1 };
    }),
    history: Array.isArray(raw?.history) ? raw.history : [],
  };
}

/**
 * 扫描 root（默认 `src/renderer/src`），按 allowlist 过滤。
 * `base` 只影响上报/匹配用的相对路径（默认仓库根）。
 */
export function scanRoot({ root = DEFAULT_ROOT, base = PKG_ROOT, allowlist = [] } = {}) {
  const allFiles = walk(root, []);
  const scanned = [];
  let skippedTests = 0;
  let skippedPopup = 0;
  for (const file of allFiles) {
    const rel = relFromBase(root, file);
    if (/\.(test|spec)\.tsx$/.test(rel)) {
      skippedTests += 1;
      continue;
    }
    if (rel.startsWith('popup/')) {
      skippedPopup += 1;
      continue;
    }
    scanned.push(file);
  }

  const allowRules = new Map();
  for (const entry of allowlist) allowRules.set(entry.file, new Set(entry.rules));
  const allowlistMatches = new Map();
  for (const entry of allowlist) allowlistMatches.set(entry.file, new Set());

  const violations = [];
  const suppressed = [];
  for (const file of scanned) {
    const rel = relFromBase(base, file);
    const rules = allowRules.get(rel);
    let found;
    try {
      found = scanSource(readFileSync(file, 'utf8'), rel);
    } catch (err) {
      throw new Error(`解析失败 ${rel}: ${err.message}`);
    }
    for (const v of found) {
      if (rules?.has(v.rule)) {
        allowlistMatches.get(rel)?.add(v.rule);
        suppressed.push(v);
      } else {
        violations.push(v);
      }
    }
  }

  return {
    scanned: scanned.length,
    skippedTests,
    skippedPopup,
    allowlistedFiles: allowlist.length,
    violations,
    suppressed,
    allowlistMatches,
  };
}

// ---------------------------------------------------------------- CLI helpers

function parseArgs(argv) {
  const out = {
    selftest: false,
    updateBaseline: false,
    checkAllowlist: false,
    allowAdd: false,
    reason: '',
    root: DEFAULT_ROOT,
    base: PKG_ROOT,
    allowlist: DEFAULT_ALLOWLIST,
    baseline: DEFAULT_BASELINE,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--selftest') out.selftest = true;
    else if (arg === '--update-baseline') out.updateBaseline = true;
    else if (arg === '--check-allowlist') out.checkAllowlist = true;
    else if (arg === '--allow-add') out.allowAdd = true;
    else if (arg === '--reason') out.reason = argv[++i] ?? '';
    else if (arg === '--root') out.root = resolve(argv[++i] ?? '');
    else if (arg === '--base') out.base = resolve(argv[++i] ?? '');
    else if (arg === '--allowlist') out.allowlist = resolve(argv[++i] ?? '');
    else if (arg === '--baseline') out.baseline = resolve(argv[++i] ?? '');
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`未知参数：${arg}`);
  }
  return out;
}

function printCoverage(result, baselineCount, newOccurrences, newSignatures, staleCount) {
  const currentSignatures = new Set(result.violations.map((v) => v.signature)).size;
  console.log(
    `airspace-guard: 扫描 ${result.scanned} 个 tsx（跳过 ${result.skippedTests} 个测试、` +
      `${result.skippedPopup} 个 popup；allowlist ${result.allowlistedFiles} 个文件）；` +
      `baseline ${baselineCount}；当前 ${result.violations.length} 处 / ${currentSignatures} 个签名；` +
      `新增 ${newOccurrences} 处 / ${newSignatures} 个签名；失效 ${staleCount}。`,
  );
}

function cleanAllowlistRules(result, allowlist) {
  const problems = [];
  for (const entry of allowlist) {
    const matched = result.allowlistMatches.get(entry.file) ?? new Set();
    for (const rule of entry.rules) {
      if (!matched.has(rule)) problems.push({ file: entry.file, rule, entry });
    }
  }
  return problems;
}

function cmdCheck(opts) {
  const allowlist = loadAllowlist(opts.allowlist);
  const baseline = loadBaseline(opts.baseline);
  const result = scanRoot({ root: opts.root, base: opts.base, allowlist });

  if (result.scanned === 0) {
    console.error('airspace-guard: 扫描到 0 个 tsx —— 扫描根或排除规则失效（拒绝假绿，契约 205③）');
    process.exit(1);
  }

  const baselineMap = new Map(baseline.entries.map((e) => [e.signature, e]));
  const current = groupViolations(result.violations);
  const fresh = [];
  for (const [signature, occurrences] of current) {
    const allowed = baselineMap.get(signature)?.count ?? 0;
    if (occurrences.length > allowed) fresh.push(...occurrences.slice(allowed));
  }
  const freshSignatures = [...new Set(fresh.map((v) => v.signature))];
  const stale = baseline.entries.filter((e) => (current.get(e.signature)?.length ?? 0) < e.count);
  const cleanRules = cleanAllowlistRules(result, allowlist);

  printCoverage(result, baseline.entries.length, fresh.length, freshSignatures.length, stale.length);

  if (fresh.length) {
    console.error(
      `\nairspace-guard: ${freshSignatures.length} 个新签名 / ${fresh.length} 处（必须改用 OverlaySurface / PopoverSurface / ColumnOverlay，或显式 data-airspace-safe="<理由>"）：`,
    );
    for (const v of fresh) {
      console.error(`  ${v.file}:${v.line}: [${v.rule}] ${v.snippet}`);
    }
  }
  if (stale.length) {
    console.warn(`\nairspace-guard: ${stale.length} 条 baseline 已失效或出现次数下降（对应代码已删/已改），请运行 --update-baseline 收紧：`);
    for (const e of stale) {
      const now = current.get(e.signature)?.length ?? 0;
      console.warn(`  ${e.file} [${e.rule}] ${e.signature}（基线 ${e.count} 处 → 当前 ${now} 处）`);
    }
  }
  if (cleanRules.length) {
    console.warn(`\nairspace-guard: allowlist 失效条目（声明的规则一条都没命中），请复核并删除：`);
    for (const p of cleanRules) console.warn(`  ${p.file} [${p.rule}] —— ${p.entry.reason || '（无理由）'}`);
  }

  if (fresh.length) process.exit(1);
  console.log('airspace-guard: OK');
}

function cmdCheckAllowlist(opts) {
  const allowlist = loadAllowlist(opts.allowlist);
  const result = scanRoot({ root: opts.root, base: opts.base, allowlist });
  if (result.scanned === 0) {
    console.error('airspace-guard: 扫描到 0 个 tsx —— 拒绝假绿（契约 205③）');
    process.exit(1);
  }
  const cleanRules = cleanAllowlistRules(result, allowlist);
  if (cleanRules.length) {
    console.error(`airspace-guard: ${cleanRules.length} 条 allowlist 规则已失效（守卫被养瞎），必须删除：`);
    for (const p of cleanRules) console.error(`  ${p.file} [${p.rule}] —— ${p.entry.reason || '（无理由）'}`);
    process.exit(1);
  }
  console.log(`airspace-guard: allowlist OK（${allowlist.length} 个文件全部命中其声明规则）`);
}

function cmdUpdateBaseline(opts) {
  if (opts.allowAdd && !normalizeText(opts.reason)) {
    console.error('airspace-guard: --allow-add 必须同时提供 --reason "<理由>"（契约 205④：棘轮只降不升，除非留下带日期的记录）');
    process.exit(1);
  }
  const allowlist = loadAllowlist(opts.allowlist);
  const old = loadBaseline(opts.baseline);
  const result = scanRoot({ root: opts.root, base: opts.base, allowlist });
  if (result.scanned === 0) {
    console.error('airspace-guard: 扫描到 0 个 tsx —— 拒绝写基线（契约 205③）');
    process.exit(1);
  }

  const oldMap = new Map(old.entries.map((e) => [e.signature, e]));
  const current = groupViolations(result.violations);
  const additions = [];
  for (const [signature, occurrences] of current) {
    if (occurrences.length > (oldMap.get(signature)?.count ?? 0)) additions.push(signature);
  }
  const removals = [...oldMap.keys()].filter((sig) => (current.get(sig)?.length ?? 0) < oldMap.get(sig).count);

  if (additions.length && !opts.allowAdd) {
    const addedOccurrences = additions.reduce(
      (sum, sig) => sum + current.get(sig).length - (oldMap.get(sig)?.count ?? 0),
      0,
    );
    console.error(
      `airspace-guard: 基线新增 ${additions.length} 个签名 / ${addedOccurrences} 处被拒绝。新代码不得落入基线；` +
        `若确属本次必须保留的存量债务，请显式 --allow-add --reason "<理由>"（会写入带日期的 history）：`,
    );
    for (const sig of additions) {
      const oldCount = oldMap.get(sig)?.count ?? 0;
      for (const v of current.get(sig).slice(oldCount)) {
        console.error(`  ${v.file}:${v.line}: [${v.rule}] ${v.snippet}`);
      }
    }
    process.exit(1);
  }

  const reviewBy = defaultReviewBy();
  const addedReason = normalizeText(opts.reason);
  const entries = [...current.entries()]
    .sort(([sigA, listA], [sigB, listB]) => {
      const a = listA[0];
      const b = listB[0];
      return a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule) || sigA.localeCompare(sigB);
    })
    .map(([signature, occurrences]) => {
      const v = occurrences[0];
      const prev = oldMap.get(signature);
      const count = occurrences.length;
      const increased = !prev || count > prev.count;
      let reason = prev?.reason || 'existing debt';
      if (increased) {
        if (!prev) reason = addedReason || reason;
        else if (addedReason && addedReason !== prev.reason) {
          reason = `${prev.reason.replace(/[。；;.\s]+$/, '')}；新增：${addedReason}`;
        }
      }
      return {
        signature,
        file: v.file,
        rule: v.rule,
        count,
        snippet: v.snippet,
        reason,
        reviewBy: increased ? reviewBy : prev?.reviewBy ?? reviewBy,
      };
    });

  const history = [...old.history];
  if (additions.length || removals.length || old.entries.length === 0) {
    const action = old.entries.length === 0 ? 'seed' : additions.length ? 'add' : 'prune';
    history.push({
      date: today(),
      action,
      signatures: additions.length ? additions : removals,
      reason: normalizeText(opts.reason) || (action === 'prune' ? 'prune stale baseline entries' : 'initial baseline'),
    });
  }

  const next = { version: 1, entries, history };
  const nextText = `${JSON.stringify(next, null, 2)}\n`;
  const prevText = existsSync(opts.baseline) ? readFileSync(opts.baseline, 'utf8') : '';
  if (nextText !== prevText) writeFileSync(opts.baseline, nextText);

  console.log(
    `airspace-guard: baseline 已更新（${entries.length} 条 / ${result.violations.length} 处；新增 ${additions.length}，移除 ${removals.length}）` +
      `${additions.length ? `；新增理由：${normalizeText(opts.reason)}` : ''}`,
  );
}

// ------------------------------------------------------------------- selftest

const SELFTEST_FIXTURES = {
  'src/renderer/src/App.tsx': `export function App(): JSX.Element { return <div className="fixed inset-0 z-10" />; }\n`,
  'src/renderer/src/components/Foo.tsx': `export function Foo(): JSX.Element { return <div className="fixed inset-0 z-50" />; }\n`,
  'src/renderer/src/components/Portal.tsx': `import { createPortal } from 'react-dom';\nexport function P(): JSX.Element { return createPortal(<div />, document.body); }\n`,
  'src/renderer/src/components/Safe.tsx': `export function S(): JSX.Element { return <div data-airspace-safe="selftest" className="fixed inset-0 z-10" />; }\n`,
  'src/renderer/src/components/SafePortal.tsx': `import { createPortal } from 'react-dom';\nexport function P(): JSX.Element { return createPortal(<div data-airspace-safe="selftest" />, document.body); }\n`,
  'src/renderer/src/components/Allowlisted.tsx': `export function A(): JSX.Element { return <div className="fixed inset-0 z-10" />; }\n`,
  'src/renderer/src/popup/Chrome.tsx': `export function C(): JSX.Element { return <div className="fixed inset-0 z-10" />; }\n`,
  'src/renderer/src/components/Bar.test.tsx': `export function B(): JSX.Element { return <div className="fixed inset-0 z-10" />; }\n`,
  'src/renderer/src/components/Plain.tsx': `export function P(): JSX.Element { return <div className="absolute inset-0" />; }\n`,
};

function writeFixture(base, rel, text) {
  const file = join(base, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function runGuardChild(args) {
  const guard = fileURLToPath(import.meta.url);
  return spawnSync(process.execPath, [guard, ...args], { encoding: 'utf8' });
}

function cmdSelftest() {
  const temp = mkdtempSync(join(tmpdir(), 'airspace-guard-selftest-'));
  const problems = [];
  const assert = (cond, message) => {
    if (!cond) problems.push(message);
  };

  try {
    const root = join(temp, 'src', 'renderer', 'src');
    for (const [rel, text] of Object.entries(SELFTEST_FIXTURES)) writeFixture(temp, rel, text);

    const allowlistPath = join(temp, 'allowlist.json');
    writeFileSync(
      allowlistPath,
      JSON.stringify([
        { file: 'src/renderer/src/components/Allowlisted.tsx', rules: ['A'], reason: 'selftest primitive owner' },
      ]),
    );
    const allowlist = loadAllowlist(allowlistPath);
    const scan = scanRoot({ root, base: temp, allowlist });
    const has = (file, rule) => scan.violations.some((v) => v.file === file && v.rule === rule);

    // 1) 根级 App.tsx 反例（M1 回归锚点）。
    assert(has('src/renderer/src/App.tsx', RULE_A), 'App.tsx 的 fixed inset-0 未被检出（根级覆盖失效）');
    // 2) components 反例。
    assert(has('src/renderer/src/components/Foo.tsx', RULE_A), 'components/Foo.tsx 的 fixed inset-0 未被检出');
    // 3) body portal 反例。
    assert(has('src/renderer/src/components/Portal.tsx', RULE_B), 'createPortal(..., document.body) 未被检出');
    // 4) safe 属性豁免（元素 + portal 子树）。
    assert(!has('src/renderer/src/components/Safe.tsx', RULE_A), 'data-airspace-safe 元素被误报');
    assert(!has('src/renderer/src/components/SafePortal.tsx', RULE_B), 'portal 子树内 data-airspace-safe 被误报');
    // 5) allowlist 豁免。
    assert(!has('src/renderer/src/components/Allowlisted.tsx', RULE_A), 'allowlist 文件被误报');
    // 6) popup 排除（独立 BrowserWindow 文档）。
    assert(!has('src/renderer/src/popup/Chrome.tsx', RULE_A), 'popup/** 未被排除');
    assert(scan.skippedPopup >= 1, 'popup 排除计数为 0（排除规则失效）');
    // 7) 测试文件排除。
    assert(!has('src/renderer/src/components/Bar.test.tsx', RULE_A), '*.test.tsx 未被排除');
    assert(scan.skippedTests >= 1, '测试排除计数为 0（排除规则失效）');
    // 8) 非 fixed 浮层不报。
    assert(!has('src/renderer/src/components/Plain.tsx', RULE_A), 'absolute inset-0 被误报');

    const baselinePath = join(temp, 'baseline.json');
    const common = ['--root', root, '--base', temp, '--allowlist', allowlistPath, '--baseline', baselinePath];

    // 9) 基线 seed：首次建立基线必须显式 --allow-add --reason，并写 history(seed)。
    const seed = runGuardChild([...common, '--update-baseline', '--allow-add', '--reason', 'selftest seed']);
    assert(seed.status === 0, `基线 seed 失败：${seed.stderr || seed.stdout}`);
    const seeded = loadBaseline(baselinePath);
    assert(seeded.entries.length > 0, '基线 seed 后为空');
    assert(seeded.history.at(-1)?.action === 'seed', '基线 seed 未写 history(seed)');

    writeFixture(temp, 'src/renderer/src/components/New.tsx', `export function N(): JSX.Element { return <div className="fixed inset-0 z-10" />; }\n`);
    // 10) 默认门禁：基线外的新签名必须 exit 1（核心棘轮判据）。
    const defaultRed = runGuardChild([...common]);
    assert(defaultRed.status === 1, `默认模式未对新签名报红：退出 ${defaultRed.status}`);
    // 11) 棘轮拒绝：未 --allow-add 时 --update-baseline 必须 exit 1 且文件不变。
    const beforeRefusal = readFileSync(baselinePath, 'utf8');
    const refusal = runGuardChild([...common, '--update-baseline']);
    assert(refusal.status === 1, `棘轮拒绝失败：无 --allow-add 却退出 ${refusal.status}`);
    assert(readFileSync(baselinePath, 'utf8') === beforeRefusal, '棘轮拒绝时基线文件被改写');

    // 12) 棘轮接受：--allow-add + --reason 必须 exit 0 并追加带日期的 history。
    const acceptance = runGuardChild([...common, '--update-baseline', '--allow-add', '--reason', 'selftest add']);
    assert(acceptance.status === 0, `棘轮接受失败：${acceptance.stderr || acceptance.stdout}`);
    const accepted = loadBaseline(baselinePath);
    const last = accepted.history.at(-1);
    assert(last?.action === 'add', `棘轮接受未写 history(add)：${JSON.stringify(last)}`);
    assert(last?.reason === 'selftest add', '棘轮接受未记录理由');
    assert(/^\d{4}-\d{2}-\d{2}$/.test(last?.date ?? ''), '棘轮接受 history 缺少日期');
    assert(
      accepted.entries.some((e) => e.file === 'src/renderer/src/components/New.tsx'),
      '棘轮接受后新签名未进入基线',
    );

    // 13) allowlist 失效：声明规则一条都没命中 → --check-allowlist exit 1。
    const staleAllowlist = join(temp, 'stale-allowlist.json');
    writeFileSync(
      staleAllowlist,
      JSON.stringify([{ file: 'src/renderer/src/components/Plain.tsx', rules: ['A'], reason: 'stale fixture' }]),
    );
    const stale = runGuardChild([
      '--root', root, '--base', temp, '--allowlist', staleAllowlist, '--baseline', baselinePath, '--check-allowlist',
    ]);
    assert(stale.status === 1, `失效 allowlist 未报红：退出 ${stale.status}`);
    const healthy = runGuardChild([
      '--root', root, '--base', temp, '--allowlist', allowlistPath, '--baseline', baselinePath, '--check-allowlist',
    ]);
    assert(healthy.status === 0, `健康 allowlist 误报：${healthy.stderr || healthy.stdout}`);

    // 14) 空扫描面必须 exit 1（假绿守卫）。
    const emptyRoot = join(temp, 'empty');
    mkdirSync(emptyRoot, { recursive: true });
    const empty = runGuardChild(['--root', emptyRoot, '--base', temp, '--allowlist', allowlistPath, '--baseline', baselinePath]);
    assert(empty.status === 1, `空扫描面未报红：退出 ${empty.status}`);

    // 15) 同文件同 class 文本新增一处必须报红：基线按「签名 → 出现次数」计数。
    //     集合式基线会把复制粘贴的既有 backdrop 静默放行（Rule A 的签名只有
    //     className 文本，天然撞签名）。
    writeFixture(
      temp,
      'src/renderer/src/components/Foo.tsx',
      `export function Foo(): JSX.Element { return <><div className="fixed inset-0 z-50" /><div className="fixed inset-0 z-50" /></>; }\n`,
    );
    const duplicateRed = runGuardChild([...common]);
    assert(duplicateRed.status === 1, `同签名重复出现未被计数：退出 ${duplicateRed.status}`);
    const beforeDuplicate = readFileSync(baselinePath, 'utf8');
    const duplicateRefusal = runGuardChild([...common, '--update-baseline']);
    assert(duplicateRefusal.status === 1, `重复出现未触发棘轮拒绝：退出 ${duplicateRefusal.status}`);
    assert(readFileSync(baselinePath, 'utf8') === beforeDuplicate, '重复出现被拒绝时基线文件被改写');
    const duplicateAcceptance = runGuardChild([...common, '--update-baseline', '--allow-add', '--reason', 'selftest duplicate count']);
    assert(duplicateAcceptance.status === 0, `重复出现棘轮接受失败：${duplicateAcceptance.stderr || duplicateAcceptance.stdout}`);
    const dupBaseline = loadBaseline(baselinePath);
    const fooEntry = dupBaseline.entries.find((e) => e.file === 'src/renderer/src/components/Foo.tsx');
    assert(fooEntry?.count === 2, `重复出现接受后基线计数未变为 2：${JSON.stringify(fooEntry)}`);
    const duplicateGreen = runGuardChild([...common]);
    assert(duplicateGreen.status === 0, `计数入基线后仍报红：${duplicateGreen.stderr || duplicateGreen.stdout}`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }

  if (problems.length) {
    console.error(`airspace-guard --selftest 失败（${problems.length} 项）：`);
    for (const p of problems) console.error(`  ✗ ${p}`);
    process.exit(1);
  }
  console.log('airspace-guard --selftest 通过：15 项正/反例判据符合预期（规则 A/B、豁免、排除、默认门禁、棘轮、allowlist、空扫描面、同签名重复计数）。');
}

// ----------------------------------------------------------------------- main

function isMain() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return pathToFileURL(resolve(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMain()) {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`airspace-guard: ${err.message}`);
    process.exit(2);
  }
  try {
    if (opts.help) {
      console.log('用法：node scripts/airspace-guard.mjs [--update-baseline [--allow-add --reason <理由>]] [--check-allowlist] [--selftest]');
    } else if (opts.selftest) {
      cmdSelftest();
    } else if (opts.updateBaseline) {
      cmdUpdateBaseline(opts);
    } else if (opts.checkAllowlist) {
      cmdCheckAllowlist(opts);
    } else {
      cmdCheck(opts);
    }
  } catch (err) {
    console.error(`airspace-guard: ${err.message}`);
    process.exit(1);
  }
}
