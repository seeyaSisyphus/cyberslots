#!/usr/bin/env node
/**
 * lint-guard.mjs — oxlint 最小规则集的棘轮门禁。
 *
 * 为什么需要这一层：oxlint 自己会以非零退出码报出全部违规，但本仓有 300+ 条存量违规，
 * 直接 `oxlint --deny` 等于把门禁钉成长期红灯 —— 那样的门禁很快会被 `|| true` 或
 * `--no-verify` 绕过，比没有更糟。故套一层**棘轮基线**：存量记进
 * `scripts/oxlint-baseline.json`（只减不增），门禁只拦**新增**违规。
 *
 * 规则面刻意只有 2 条（见 .oxlintrc.json）：no-unused-vars + no-floating-promises。
 * 本仓已有 hooks-guard / check-reuse / ui-guard / agents-md 四道 AST 与文档守卫，
 * lint 的定位是补「未使用变量」与「未处理的 Promise」这两类守卫没覆盖的、且
 * 有真实缺陷含义的问题；不引入风格规则（缩进/引号/排序），避免演变成风格战争。
 *
 * 命令：
 *   node scripts/lint-guard.mjs                  # 门禁：基线外新增违规即红
 *   node scripts/lint-guard.mjs --report         # 只读：按规则/文件列出存量违规
 *   node scripts/lint-guard.mjs --selftest       # 合成反例自检（证明判据真会红）
 *   node scripts/lint-guard.mjs --update-baseline # 棘轮下调：把当前违规写成新基线
 *   node scripts/lint-guard.mjs --staged         # 只查暂存文件（pre-commit 钩子用）
 *
 * 纪律：本脚本只读 oxlint 输出；`--update-baseline` 只改基线文件，且**拒绝增项**。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const BASELINE_FILE = path.join(ROOT, 'scripts', 'oxlint-baseline.json');
const OXLINT_BIN = path.join(ROOT, 'node_modules', 'oxlint', 'bin', 'oxlint');

/** 扫描面：产品代码 + 测试 + 脚本。构建产物由 .oxlintrc.json 的 ignorePatterns 排除。
 *
 * 例外（写在 .oxlintrc.json 的 ignorePatterns 里，只有文件名、无注释可写）：
 * `scripts/phase-x-removal.cjs` / `scripts/phase-x-summary.cjs` 是 Phase X 归档的
 * 一次性 markdown 生成脚本（c80975b2 原样提交）：模板字符串里内嵌了**未转义**的
 * ``` 代码围栏，从诞生起就不是合法 JS（真正的产出物已是同名 .md）。它们不是可维护
 * 代码，修 JS 语法只会改写归档正文，故不纳入 lint 面；要归档就整份删除。 */
const TARGETS = ['src', 'mobile/src', 'test', 'scripts'];

// ------------------------------------------------------------------ oxlint

/**
 * 跑 oxlint 并解析 JSON 输出。
 *
 * oxlint 在有违规时退出码为 1，故不能以退出码判断「执行失败」——只有拿不到 JSON
 * 才算真失败（配置错误 / 二进制缺失）。`--type-aware` 是 no-floating-promises 的
 * 前提（该规则需要类型信息），也是 mobile/tsconfig.json 不能有 baseUrl 的原因。
 *
 * `files` 非空时**只**检查这些文件（pre-commit 的暂存面）；为空才扫全量 `TARGETS`。
 * 两者是互斥的扫描面：若把显式文件追加在全量目标之前，钩子会连带报出全仓存量违规，
 * 于是每一次提交都被拦下 —— 开发者会永久改用 `--no-verify`，门禁反而彻底失效。
 */
function runOxlint(files = []) {
  const targets = files.length ? files : TARGETS;
  let stdout;
  try {
    stdout = execFileSync(
      process.execPath,
      [OXLINT_BIN, '--type-aware', '--format=json', ...targets],
      { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
    );
  } catch (err) {
    // 退出码 1 = 有违规，stdout 仍是完整 JSON；其它情况才视为执行失败。
    if (err.stdout) stdout = err.stdout;
    else throw new Error(`oxlint 执行失败：${err.message}`);
  }
  const start = stdout.indexOf('{');
  if (start < 0) throw new Error(`oxlint 未输出 JSON（前 400 字符）：${stdout.slice(0, 400)}`);
  let parsed;
  try {
    parsed = JSON.parse(stdout.slice(start));
  } catch (err) {
    throw new Error(`oxlint 输出不是合法 JSON：${err.message}`);
  }
  return parsed.diagnostics ?? [];
}

/** 归一化成稳定的违规标识：`相对路径|规则名`（行号不入键 —— 行号会随无关编辑漂移）。 */
function toViolations(diagnostics) {
  const seen = new Map();
  for (const d of diagnostics) {
    const rel = path.relative(ROOT, d.filename).split(path.sep).join('/');
    const rule = String(d.code ?? 'unknown');
    const key = `${rel}|${rule}`;
    if (!seen.has(key)) seen.set(key, { path: rel, rule, count: 0 });
    seen.get(key).count += 1;
  }
  return [...seen.values()].sort((a, b) => a.path.localeCompare(b.path) || a.rule.localeCompare(b.rule));
}

function violationKey(v) {
  return `${v.path}|${v.rule}`;
}

function readBaselineEntries() {
  if (!fs.existsSync(BASELINE_FILE)) return [];
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));
  } catch (err) {
    throw new Error(`基线文件不是合法 JSON（${path.relative(ROOT, BASELINE_FILE)}）：${err.message}`);
  }
  const list = Array.isArray(parsed?.violations) ? parsed.violations : [];
  return list
    .map((v) => {
      if (typeof v === 'string') {
        const sep = v.lastIndexOf('|');
        return sep < 0 ? null : { path: v.slice(0, sep), rule: v.slice(sep + 1), count: 1 };
      }
      return v && typeof v.path === 'string' && typeof v.rule === 'string'
        ? { path: v.path, rule: v.rule, count: Number.isFinite(v.count) ? v.count : 1 }
        : null;
    })
    .filter(Boolean);
}

function readBaseline() {
  return readBaselineEntries().map(violationKey).sort();
}

function readBaselineCounts() {
  return new Map(readBaselineEntries().map((v) => [violationKey(v), v.count]));
}

/** 纯函数：棘轮比较（新增 = 红；已消解 = 提示收紧）。 */
function evaluate(violations, baselineKeys) {
  const known = new Set(baselineKeys);
  const present = new Set(violations.map(violationKey));
  return {
    added: violations.filter((v) => !known.has(violationKey(v))),
    resolved: [...known].filter((k) => !present.has(k)).sort(),
  };
}

/** 纯函数：暂存面按计数比较，存量额度内放行，同文件同规则新增仍拦截。 */
function evaluateStaged(violations, baselineCounts) {
  return violations
    .map((v) => ({ ...v, addedCount: v.count - (baselineCounts.get(violationKey(v)) ?? 0) }))
    .filter((v) => v.addedCount > 0);
}

function writeBaseline(violations) {
  const payload = {
    $comment:
      'oxlint 最小规则集（no-unused-vars / no-floating-promises）棘轮基线。只减不增 —— ' +
      '新增违规一律被门禁拦下；存量修复后运行 `node scripts/lint-guard.mjs --update-baseline` 收紧。' +
      '键为 `<相对路径>|<规则名>`；行号不入键（会随无关编辑漂移）。',
    generatedBy: 'scripts/lint-guard.mjs --update-baseline',
    violations: violations.map((v) => ({ path: v.path, rule: v.rule, count: v.count })),
  };
  fs.writeFileSync(BASELINE_FILE, JSON.stringify(payload, null, 2) + '\n', 'utf8');
}

// ------------------------------------------------------------------ 模式

function cmdReport() {
  const violations = toViolations(runOxlint());
  const byRule = new Map();
  for (const v of violations) {
    if (!byRule.has(v.rule)) byRule.set(v.rule, []);
    byRule.get(v.rule).push(v);
  }
  console.log(`[lint] 存量违规 ${violations.length} 处（按 路径|规则 去重）：`);
  for (const [rule, list] of [...byRule].sort()) {
    const total = list.reduce((s, v) => s + v.count, 0);
    console.log(`\n  ${rule}（${list.length} 个文件 / ${total} 处）`);
    for (const v of list.slice(0, 40)) console.log(`    ${v.path}  ×${v.count}`);
    if (list.length > 40) console.log(`    … 其余 ${list.length - 40} 个文件省略`);
  }
}

function cmdCheck() {
  const violations = toViolations(runOxlint());
  const baseline = readBaseline();
  const { added, resolved } = evaluate(violations, baseline);
  const cov = `违规 ${violations.length} / 基线 ${baseline.length}`;

  if (added.length) {
    console.error(`[lint] 失败（${cov}）：${added.length} 处基线外新增违规`);
    for (const v of added.slice(0, 40)) console.error(`  ✗ ${v.path}  ← ${v.rule}（×${v.count}）`);
    if (added.length > 40) console.error(`  … 其余 ${added.length - 40} 条省略`);
    console.error('  处理：修掉它们（未使用的变量删掉；未处理的 Promise 加 await 或 void）。');
    process.exit(1);
  }

  console.log(`[lint] 通过（${cov}）：基线外无新增违规。`);
  if (resolved.length) {
    console.log(
      `  提示：${resolved.length} 个基线项已修复。运行 \`node scripts/lint-guard.mjs --update-baseline\` 收紧基线。`,
    );
  }
}

/**
 * pre-commit 用：只检查暂存文件。
 *
 * 与全量 check 共用同一份棘轮基线，但按 `路径|规则` 比较**当前计数**：
 * 存量额度内放行（否则碰一下带历史违规的文件就只能 `--no-verify`），
 * 同文件同规则多出或全新违规仍拦截。无暂存文件时直接放行（如纯文档提交）。
 */
function cmdStaged() {
  let staged;
  try {
    staged = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
  } catch (err) {
    throw new Error(`无法读取暂存文件列表：${err.message}`);
  }
  const files = staged
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(s))
    .filter((s) => fs.existsSync(path.join(ROOT, s)));

  if (!files.length) {
    console.log('[lint] staged：无待检查的源码文件，跳过。');
    return;
  }

  let diagnostics;
  try {
    diagnostics = runOxlint(files);
  } catch (err) {
    throw new Error(`oxlint（staged）执行失败：${err.message}`);
  }
  const violations = toViolations(diagnostics);
  const added = evaluateStaged(violations, readBaselineCounts());
  if (added.length) {
    console.error(`[lint] staged 失败：${added.length} 项超出基线额度`);
    for (const v of added) {
      console.error(`  ✗ ${v.path}  ← ${v.rule}（新增 ${v.addedCount} 处 / 当前 ${v.count} 处）`);
    }
    console.error('  提交被拦下。修掉新增违规后重新提交，或用 `git commit --no-verify` 显式跳过（不推荐）。');
    process.exit(1);
  }
  const inherited = violations.reduce((sum, v) => sum + v.count, 0);
  const suffix = inherited ? `（存量 ${inherited} 处在基线内）` : '';
  console.log(`[lint] staged 通过：${files.length} 个暂存文件，无新增违规${suffix}。`);
}

function cmdUpdateBaseline() {
  const violations = toViolations(runOxlint());
  const exists = fs.existsSync(BASELINE_FILE);
  const previous = readBaseline();

  if (exists) {
    const added = evaluate(violations, previous).added;
    if (added.length) {
      console.error(`[lint] 拒绝更新基线：${added.length} 处新增违规不在旧基线内`);
      for (const v of added.slice(0, 40)) console.error(`  ✗ ${v.path}  ← ${v.rule}`);
      console.error('  基线只减不增 —— 请先修掉这些违规，而不是把它们记成「存量」。');
      process.exit(1);
    }
  }

  writeBaseline(violations);
  console.log(
    `[lint] 基线已${exists ? '收紧' : '建立'}：${previous.length} → ${violations.length} 项。`,
  );
}

/** 合成反例自检：证明棘轮与去重键对反例真的会红。 */
function cmdSelftest() {
  const problems = [];

  // 1) 归一化：同一文件同一规则多行 → 一个键 + 计数；不同规则 → 不同键。
  const diags = [
    { filename: path.join(ROOT, 'src/main/a.ts'), code: 'eslint(no-unused-vars)' },
    { filename: path.join(ROOT, 'src/main/a.ts'), code: 'eslint(no-unused-vars)' },
    { filename: path.join(ROOT, 'src/main/a.ts'), code: 'typescript(no-floating-promises)' },
  ];
  const vs = toViolations(diags);
  if (vs.length !== 2) problems.push(`[selftest] 去重键错：应为 2 条，得到 ${vs.length}`);
  const unused = vs.find((v) => v.rule.includes('no-unused-vars'));
  if (unused?.count !== 2) problems.push(`[selftest] 计数错：应为 2，得到 ${unused?.count}`);
  if (unused?.path !== 'src/main/a.ts') {
    problems.push(`[selftest] 路径未归一化为相对 posix：${unused?.path}`);
  }

  // 2) 棘轮：空基线下必须全部算新增（门禁判红）；记入基线后转绿。
  const base = vs.map(violationKey);
  if (evaluate(vs, []).added.length !== vs.length) {
    problems.push('[selftest] 空基线下未把全部违规算作新增（门禁是瞎的）');
  }
  if (evaluate(vs, base).added.length !== 0) {
    problems.push('[selftest] 记入基线后仍算新增（棘轮比较失效）');
  }

  // 3) 新增一条不在基线里的违规 → 必须只报那一条。
  const extra = [...vs, { path: 'src/main/b.ts', rule: 'eslint(no-unused-vars)', count: 1 }];
  const added = evaluate(extra, base).added;
  if (added.length !== 1 || added[0].path !== 'src/main/b.ts') {
    problems.push(`[selftest] 新增违规未被精确识别：${JSON.stringify(added)}`);
  }

  // 4) 已消解：基线里有、当前没有 → resolved（提示收紧基线）。
  const resolved = evaluate([], base).resolved;
  if (resolved.length !== base.length) {
    problems.push('[selftest] 已消解项未被识别');
  }

  // 5) 暂存面按计数：存量额度内放行；同文件同规则多出、全新文件仍拦截。
  const counts = new Map(vs.map((v) => [violationKey(v), v.count]));
  if (evaluateStaged(vs, counts).length !== 0) {
    problems.push('[selftest] 暂存面未放行基线额度内的存量违规');
  }
  if (evaluateStaged(vs, new Map()).length !== vs.length) {
    problems.push('[selftest] 暂存面空基线下未把全部违规算作新增');
  }
  const over = evaluateStaged(
    [{ path: 'src/main/a.ts', rule: 'eslint(no-unused-vars)', count: 3 }],
    counts,
  );
  if (over.length !== 1 || over[0].addedCount !== 1) {
    problems.push(`[selftest] 暂存面未识别同文件同规则的新增计数：${JSON.stringify(over)}`);
  }
  const fresh = evaluateStaged([{ path: 'src/main/c.ts', rule: 'eslint(no-unused-vars)', count: 1 }], counts);
  if (fresh.length !== 1 || fresh[0].path !== 'src/main/c.ts') {
    problems.push(`[selftest] 暂存面未识别全新违规：${JSON.stringify(fresh)}`);
  }

  if (problems.length) {
    console.error('[lint] selftest 失败：');
    for (const p of problems) console.error('  ✗ ' + p);
    process.exit(1);
  }
  console.log('[lint] selftest 通过：去重键、计数、棘轮新增/消解与暂存面计数判定均符合预期。');
}

// -------------------------------------------------------------------- main

const argv = process.argv.slice(2);
try {
  if (argv.includes('--selftest')) cmdSelftest();
  else if (argv.includes('--report')) cmdReport();
  else if (argv.includes('--staged')) cmdStaged();
  else if (argv.includes('--update-baseline')) cmdUpdateBaseline();
  else cmdCheck();
} catch (err) {
  console.error(`[lint] ${err.message}`);
  process.exit(1);
}
