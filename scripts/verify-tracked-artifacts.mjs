#!/usr/bin/env node
/**
 * verify-tracked-artifacts.mjs — 仓库卫生门禁：拦住「一次性散落物」入库。
 *
 * 背景：本仓开发期会在根目录与 scripts/ 留下成批一次性产物 —— shell 重定向写错的
 * 数字文件与 `$null`、临时抓图 `.tmp-*.png`、临时补丁 `patch*.txt` / `__patch_*.py`、
 * 以及几十个 `scripts/probe-*.mjs` 探针。它们对**当时那一次**排查有用，对后来者只是噪音：
 * 既混进全仓搜索面，又会被误当成正式工具去维护。逐个删是治标 —— 只要没有门禁，下一轮
 * 排查又会原样长回来。本脚本把「什么不许入库」写成可执行判据。
 *
 * 判据只认**索引里的路径**（`git ls-files`），不扫工作区：未跟踪的散落物是开发者自己的
 * 草稿，不该被门禁管；入库才是承诺。
 *
 * 棘轮而非大爆炸：存量违规记在 `scripts/tracked-artifacts-baseline.json`（只减不增）。
 * 门禁对**基线外的新增**立即生效；存量按人工确认逐个 `git rm --cached` 后退出基线 ——
 * 一次清理七十个文件既不可评审也不可回滚。
 *
 * 命令：
 *   node scripts/verify-tracked-artifacts.mjs                   # 门禁：基线外新增违规即红
 *   node scripts/verify-tracked-artifacts.mjs --report          # 只读：按规则列出全部存量违规（人工确认用）
 *   node scripts/verify-tracked-artifacts.mjs --selftest        # 合成反例自检（证明判据真会红）
 *   node scripts/verify-tracked-artifacts.mjs --update-baseline # 棘轮下调：把当前违规写成新基线
 *
 * 纪律：本脚本只读 git 索引与磁盘元数据；`--update-baseline` 只改基线文件，且**拒绝增项**。
 * 永不 `git rm`、永不删磁盘文件 —— 清理由人工确认后单独提交。
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const BASELINE_FILE = path.join(ROOT, 'scripts', 'tracked-artifacts-baseline.json');

/**
 * 黑名单规则表。每条 = 一个可执行判据 + 一句「为什么它不该入库」。
 *
 * `test(file, base)` 收到的 `file` 一律是 posix 风格相对路径（git 索引的原生形式），
 * 与运行平台无关 —— Windows 上 `git ls-files` 也返回 `/` 分隔。
 */
const RULES = [
  {
    id: 'tmp-scratch',
    test: (file, base) => base.startsWith('.tmp-') || base.startsWith('.tmp_'),
    why: '临时草稿（抓图 / 中间产物），名字本身已声明「用完即弃」',
  },
  {
    id: 'numeric-name',
    test: (file, base) => /^\d+$/.test(base),
    why: 'shell 重定向写错文件描述符的产物（如 `cmd 2> 1` 少了个 `&`），名字与内容都无意义',
  },
  {
    id: 'null-redirect',
    test: (file, base) => base === '$null',
    why: 'PowerShell 重定向在 cmd/bash 里未展开时落下的字面量文件（`> $null` 没被吃掉）',
  },
  {
    id: 'adhoc-patch',
    test: (file, base) => /^patch.*\.txt$/.test(base),
    why: '一次性补丁转储；改动应走 git，补丁文件既不可评审又会立刻过期',
  },
  {
    id: 'oneshot-patch-script',
    test: (file, base) => /^__patch_.*\.py$/.test(base),
    why: '一次性改写脚本（`__` 前缀即临时标记），改完即弃，不是仓库工具',
  },
  {
    id: 'oneshot-probe',
    // 排除 `*.test.*`：探针跑完即弃，但**探针判据的回归测试**是长期资产
    // （如 scripts/probe-relay-health.test.ts 锁住滑动窗口算法口径），vitest 会跑到它。
    test: (file) => /^scripts\/probe-.*\.(mjs|cjs|js|ts)$/.test(file) && !/\.test\.[a-z]+$/.test(file),
    why: '一次性探针脚本；结论应沉淀进 docs/ 或测试，脚本本身不入库',
  },
  {
    id: 'tmp-script',
    test: (file) => /^scripts\/tmp-/.test(file),
    why: '临时脚本 / 临时输出（`tmp-` 前缀即用完即弃）',
  },
  {
    id: 'root-build-bundle',
    // 只认**仓库根**的 index.js：真实入口是 `out/main/index.js`（package.json main），
    // 根目录同名文件必是打包残留（electron-vite / esbuild 输出被 `outDir` 写错或多跑一次
    // 落在了 cwd）。子目录里的 `index.js`（out/、源码 barrel、第三方包）不受影响。
    test: (file) => file === 'index.js',
    why: '仓库根的打包 bundle 残留（真实入口在 out/main/index.js），根目录不应有产物入口',
  },
  {
    id: 'local-privacy-denylist',
    test: (file) =>
      /(?:^|\/)\.dev\/pii-denylist/iu.test(file) ||
      /(?:^|\/)\.pii-denylist/iu.test(file) ||
      /(?:^|\/)pii-denylist\.local/iu.test(file),
    why: '本地隐私特殊词黑名单（严禁入库；必须严格留在 .gitignore 中）',
  },
];

// ------------------------------------------------------------------ core

/** 读取 `root` 的 git 索引路径清单（posix 分隔，已排序去重）。 */
function listTracked(root) {
  let out;
  try {
    out = execFileSync('git', ['ls-files', '-z'], {
      cwd: root,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (err) {
    throw new Error(`无法读取 git 索引（${root}）：${err.message}`);
  }
  return [...new Set(out.split('\0').filter(Boolean))].sort();
}

/** 纯判据：一条索引路径命中哪条规则（都不命中返回 null）。 */
function classify(file) {
  const base = path.posix.basename(file);
  for (const rule of RULES) if (rule.test(file, base)) return rule;
  return null;
}

/** 扫描 `root` 索引，返回全部违规（按路径排序）。 */
function collectViolations(root) {
  const out = [];
  for (const file of listTracked(root)) {
    const rule = classify(file);
    if (rule) out.push({ path: file, rule: rule.id, why: rule.why });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** 检测 git 索引中仅大小写不同的路径冲突（Windows/macOS 大小写不敏感文件系统检出后会互踩）。 */
function findCaseCollisions(trackedFiles) {
  const groups = new Map();
  for (const file of trackedFiles) {
    const key = file.toLowerCase();
    let list = groups.get(key);
    if (!list) {
      list = [];
      groups.set(key, list);
    }
    list.push(file);
  }
  return [...groups.values()].filter((paths) => paths.length > 1).sort((a, b) => a[0].localeCompare(b[0]));
}

/** 棘轮比较：新增（红）与已消解（提示下调基线）。 */
function evaluate(violations, baselinePaths) {
  const known = new Set(baselinePaths);
  const present = new Set(violations.map((v) => v.path));
  return {
    added: violations.filter((v) => !known.has(v.path)),
    resolved: [...known].filter((p) => !present.has(p)).sort(),
  };
}

function readBaseline() {
  if (!fs.existsSync(BASELINE_FILE)) return [];
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));
  } catch (err) {
    throw new Error(`基线文件不是合法 JSON（${BASELINE_FILE}）：${err.message}`);
  }
  const list = Array.isArray(parsed?.violations) ? parsed.violations : [];
  return list.map((v) => (typeof v === 'string' ? v : v.path)).filter(Boolean).sort();
}

function writeBaseline(paths) {
  const payload = {
    $comment:
      '仓库卫生门禁（scripts/verify-tracked-artifacts.mjs）基线：存量一次性散落物。只减不增 —— ' +
      '新增违规一律被门禁拦下；存量按人工确认逐个 `git rm --cached`（保留磁盘文件）后，' +
      '运行 `node scripts/verify-tracked-artifacts.mjs --update-baseline` 退出基线。',
    generatedBy: 'scripts/verify-tracked-artifacts.mjs --update-baseline',
    violations: paths.map((p) => ({ path: p, rule: classify(p)?.id ?? 'unknown' })),
  };
  fs.writeFileSync(BASELINE_FILE, JSON.stringify(payload, null, 2) + '\n', 'utf8');
}

const HARD_RULES = [
  {
    id: 'harness-runtime-zero-tolerance',
    test: (file) =>
      file.startsWith('.dev/harness') ||
      file.startsWith('.dev/test-runs/') ||
      file.startsWith('.dev/mobile-sim') ||
      /(?:^|\/)mobile-sim\.json$/u.test(file) ||
      /(?:^|\/)harness-current-[^/]+\.json$/u.test(file),
    why: 'Harness instance/token/runtime 与测试产物只允许本机留存，强制 add 也绝不入库',
  },
];

function collectHardViolations(root) {
  const out = [];
  for (const file of listTracked(root)) {
    const rule = HARD_RULES.find((candidate) => candidate.test(file));
    if (rule) out.push({ path: file, rule: rule.id, why: rule.why });
  }
  return out;
}

// ------------------------------------------------------------------ modes

function cmdReport() {
  const violations = collectViolations(ROOT);
  const byRule = new Map();
  for (const v of violations) {
    if (!byRule.has(v.rule)) byRule.set(v.rule, []);
    byRule.get(v.rule).push(v.path);
  }
  console.log(`[tracked-artifacts] 索引 ${listTracked(ROOT).length} 个文件，违规 ${violations.length} 个：`);
  for (const rule of RULES) {
    const list = byRule.get(rule.id);
    if (!list?.length) continue;
    console.log(`\n  ${rule.id}（${list.length}）— ${rule.why}`);
    for (const p of list) console.log(`    ${p}`);
  }
  console.log('\n人工确认后逐个 `git rm --cached <路径>`（保留磁盘文件），再跑 --update-baseline。');
}

function cmdCheck() {
  const tracked = listTracked(ROOT);
  const collisions = findCaseCollisions(tracked);
  if (collisions.length) {
    console.error(
      `[tracked-artifacts] 失败（索引 ${tracked.length}）：发现 ${collisions.length} 组仅大小写不同的已跟踪路径（Windows/macOS 会互相覆盖导致工作区永久脏）`,
    );
    for (const group of collisions.slice(0, 20)) console.error(`  ✗ ${group.join('  ↔  ')}`);
    if (collisions.length > 20) console.error(`  … 其余 ${collisions.length - 20} 组省略`);
    console.error('  处理：将其中一方 `git mv` 为不冲突的文件名（不要仅 `git rm --cached`，以免 Linux/macOS 丢文件）。');
    process.exit(1);
  }

  const hardViolations = collectHardViolations(ROOT);
  if (hardViolations.length) {
    console.error(`[tracked-artifacts] 失败（零容忍）：${hardViolations.length} 个 Harness runtime/测试产物被强制加入索引`);
    for (const violation of hardViolations) console.error(`  ✗ ${violation.path} ← ${violation.why}`);
    process.exit(1);
  }

  const violations = collectViolations(ROOT);
  const baseline = readBaseline();
  const { added, resolved } = evaluate(violations, baseline);
  const cov = `索引 ${tracked.length} / 违规 ${violations.length} / 基线 ${baseline.length}`;

  if (added.length) {
    console.error(`[tracked-artifacts] 失败（${cov}）：${added.length} 个基线外新增散落物`);
    for (const v of added.slice(0, 40)) console.error(`  ✗ ${v.path}  ← ${v.rule}：${v.why}`);
    if (added.length > 40) console.error(`  … 其余 ${added.length - 40} 条省略`);
    console.error('  处理：这类文件不应入库。删除它们；若确属长期工具，请改名去掉一次性前缀后重跑。');
    process.exit(1);
  }

  console.log(`[tracked-artifacts] 通过（${cov}）：基线外无新增散落物。`);
  if (resolved.length) {
    console.log(
      `  提示：${resolved.length} 个基线项已不在索引里（已清理）。` +
        '运行 `node scripts/verify-tracked-artifacts.mjs --update-baseline` 收紧基线。',
    );
  }
}

function cmdUpdateBaseline() {
  const hardViolations = collectHardViolations(ROOT);
  if (hardViolations.length) {
    console.error(`[tracked-artifacts] 拒绝更新基线：${hardViolations.length} 个 Harness runtime 属于零容忍项，不可豁免`);
    process.exit(1);
  }
  const violations = collectViolations(ROOT);
  const current = violations.map((v) => v.path);
  const exists = fs.existsSync(BASELINE_FILE);
  const previous = readBaseline();

  if (exists) {
    // 棘轮：只许减，不许增。新增违规必须先去修，而不是记进基线。
    const added = evaluate(violations, previous).added;
    if (added.length) {
      console.error(`[tracked-artifacts] 拒绝更新基线：${added.length} 个新增违规不在旧基线内`);
      for (const v of added.slice(0, 40)) console.error(`  ✗ ${v.path}  ← ${v.rule}`);
      console.error('  基线只减不增 —— 请先修掉这些文件，而不是把它们记成「存量」。');
      process.exit(1);
    }
  }

  writeBaseline(current);
  console.log(
    `[tracked-artifacts] 基线已${exists ? '收紧' : '建立'}：${previous.length} → ${current.length} 项。`,
  );
}

/** 合成反例自检：证明判据「真会红」，而不是只返回了一个空数组。 */
function cmdSelftest() {
  const problems = [];

  // 1) 判据面：每条规则一个正例（必须命中）+ 一个合法反例（必须不命中，防规则写宽误伤）。
  const cases = [
    { rule: 'tmp-scratch', hit: '.tmp-crop-sidebar.png', miss: 'src/main/index.ts' },
    { rule: 'numeric-name', hit: '1772', miss: 'docs/features/04-features/04-47-dsh-engine.md' },
    { rule: 'null-redirect', hit: '$null', miss: 'scripts/dist.mjs' },
    { rule: 'adhoc-patch', hit: 'patch1.txt', miss: 'docs/logging.md' },
    { rule: 'oneshot-patch-script', hit: '__patch_docs.py', miss: 'scripts/gen-icon.mjs' },
    { rule: 'oneshot-probe', hit: 'scripts/probe-claude.mjs', miss: 'scripts/dist.mjs' },
    // 探针判据的回归测试是长期资产，必须放行（vitest 会跑到它）。
    { rule: 'oneshot-probe', hit: 'scripts/probe-fp-fold-json.cjs', miss: 'scripts/probe-relay-health.test.ts' },
    { rule: 'tmp-script', hit: 'scripts/tmp-screen.png', miss: 'scripts/ci-guard.mjs' },
    // 根目录打包 bundle 拦截；`out/main/index.js` 才是真实入口，必须放行（不能被 base 名误伤）。
    { rule: 'root-build-bundle', hit: 'index.js', miss: 'out/main/index.js' },
    // 本地隐私特殊词黑名单严禁入库；`scripts/lib/piiDenylist.mjs` 是代码实现，必须放行。
    { rule: 'local-privacy-denylist', hit: '.dev/pii-denylist.local.txt', miss: 'scripts/lib/piiDenylist.mjs' },
    { rule: 'local-privacy-denylist', hit: 'sub/.pii-denylist.local', miss: 'scripts/repo-pii-guard.mjs' },
  ];
  for (const c of cases) {
    const got = classify(c.hit)?.id ?? null;
    if (got !== c.rule) problems.push(`[selftest] 规则 ${c.rule} 漏判合成违规 ${c.hit}（判为 ${got}）`);
    const missHit = classify(c.miss);
    if (missHit) problems.push(`[selftest] 规则 ${missHit.id} 误伤合法路径 ${c.miss}`);
  }

  // 2) 端到端：在临时 git 仓库里放合成违规，断言门禁判定为 exit 1；写进基线后转 0。
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-tracked-artifacts-selftest-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: tmp, stdio: 'ignore' });
    const synthetic = [
      '1772',
      '$null',
      'patch1.txt',
      '__patch_docs.py',
      '.tmp-shot.png',
      'scripts/probe-synthetic.mjs',
      'scripts/tmp-out.txt',
      'index.js',
      '.dev/pii-denylist.local.txt',
    ];
    const hardSynthetic = [
      '.dev/harness/instance.json',
      '.dev/test-runs/run-1/errors.ndjson',
      '.dev/harness-current-repo-profile.json',
      '.dev/harness-cache/bridge.mjs',
      '.dev/mobile-sim-default.json',
    ];
    const legit = 'src/main/index.ts';
    for (const f of [...synthetic, ...hardSynthetic, legit]) {
      const abs = path.join(tmp, f);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, 'x\n', 'utf8');
    }
    execFileSync('git', ['add', '-f', '--', ...synthetic, ...hardSynthetic, legit], { cwd: tmp, stdio: 'ignore' });

    const hardFound = collectHardViolations(tmp).map((v) => v.path);
    for (const f of hardSynthetic) {
      if (!hardFound.includes(f)) problems.push(`[selftest] 强制 add 的 Harness runtime 未被零容忍判据拦截：${f}`);
    }

    const found = collectViolations(tmp).map((v) => v.path);
    for (const f of synthetic) {
      if (!found.includes(f)) problems.push(`[selftest] 端到端漏判合成违规 ${f}`);
    }
    if (found.includes(legit)) problems.push(`[selftest] 端到端误伤合法文件 ${legit}`);

    // 空基线 → 全部算新增 → 门禁必须判红（exit 1）。
    const gateExitOnSynthetic = evaluate(collectViolations(tmp), []).added.length > 0 ? 1 : 0;
    if (gateExitOnSynthetic !== 1) {
      problems.push('[selftest] 端到端：空基线下合成违规未触发 exit 1（门禁是瞎的）');
    }
    // 全部记入基线 → 无新增 → 门禁转绿（exit 0），证明棘轮比较本身有效。
    const gateExitWithBaseline = evaluate(collectViolations(tmp), synthetic).added.length > 0 ? 1 : 0;
    if (gateExitWithBaseline !== 0) {
      problems.push('[selftest] 端到端：记入基线后仍判红（棘轮比较失效）');
    }

    // 3) 大小写冲突检出：仅通过 git index 注入两条仅大小写不同的条目（Windows/Linux 通用，无需物理双文件）。
    if (findCaseCollisions(listTracked(tmp)).length !== 0) {
      problems.push('[selftest] 正常仓库不应报大小写冲突');
    }
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: tmp,
      input: 'case collision check\n',
      encoding: 'utf8',
    }).trim();
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${blob},docs/CaseCollision.md`], {
      cwd: tmp,
      stdio: 'ignore',
    });
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${blob},docs/casecollision.md`], {
      cwd: tmp,
      stdio: 'ignore',
    });
    const caseHits = findCaseCollisions(listTracked(tmp));
    if (
      caseHits.length !== 1 ||
      !caseHits[0].includes('docs/CaseCollision.md') ||
      !caseHits[0].includes('docs/casecollision.md')
    ) {
      problems.push(`[selftest] 大小写冲突未检出：${JSON.stringify(caseHits)}`);
    }

    console.log(
      `[tracked-artifacts] selftest 判据面 ${cases.length} 条规则；` +
        `端到端合成反例 ${synthetic.length} 个 → 门禁判定 exit ${gateExitOnSynthetic}（预期 1）；` +
        `记入基线后 exit ${gateExitWithBaseline}（预期 0）；大小写冲突 ${caseHits.length} 组（预期 1）。`,
    );
  } catch (err) {
    problems.push(`[selftest] 端到端自检无法完成：${err.message}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  if (problems.length) {
    console.error('[tracked-artifacts] selftest 失败：');
    for (const p of problems) console.error('  ✗ ' + p);
    process.exit(1);
  }
  console.log('[tracked-artifacts] selftest 通过：判据与棘轮都对合成反例生效。');
}

// -------------------------------------------------------------------- main

const argv = process.argv.slice(2);
try {
  if (argv.includes('--selftest')) cmdSelftest();
  else if (argv.includes('--report')) cmdReport();
  else if (argv.includes('--update-baseline')) cmdUpdateBaseline();
  else cmdCheck();
} catch (err) {
  console.error(`[tracked-artifacts] ${err.message}`);
  process.exit(1);
}
