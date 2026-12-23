#!/usr/bin/env node
/**
 * engine-fixture-guard — G3「没有复现夹具就不许修」（架构文档 §3 G3；契约 546）。
 *
 * 为什么需要它：引擎适配器的绝大多数事故（Kimi 2.5 那轮 8 个 fix 里 5 个）都是
 * 「上游帧变了 / 生命周期语义写错了」——改完代码能跑，但**没有任何永久回归资产**，
 * 下次升级同一个坑再踩一遍。本门禁把「修 bug 必须同批留下复现证据」从口头约定变成
 * 可执行论断：动了 `src/main/engine/<engine>/` 下的非测试源码，就必须同批新增/修改
 *   · `test/snapshots/<engine>/` 的录制夹具（真帧回放），或
 *   · 该引擎的测试文件（`src/main/engine/<engine>/*.test.ts` / `test/**<engine>*`）
 * 否则红。确实无法复现（例如纯上游行为变更、需要真人账号）时，用**显式豁免**：
 * 提交信息里带一行 `Engine-Fixture-Waiver: <机制级理由>`，或环境变量
 * `ENGINE_FIXTURE_WAIVER=<理由>`（CI 不收环境变量，只认提交信息）。
 *
 * 判定面（为什么是路径而不是 diff 内容）：
 *   · 只认「同批变更」的文件集，不做语义猜测 —— 猜「这个测试算不算复现」正是
 *     假绿来源；
 *   · 夹具/测试是否真的覆盖被改逻辑，仍由 `engine-doctor` / 回放 / 认证台账回答，
 *     本门禁只保证「没有证据就不许收尾」这一步。
 *
 * 本门禁**不**覆盖 `src/main/engine/*.ts` 共享件（toolCard / turnRetry 等）：
 * 它们的回归锚点在各自单测与跨引擎回放，不属于单一引擎的夹具义务。
 *
 * 命令：
 *   node scripts/engine-fixture-guard.mjs                 # 默认：基线提交..HEAD 逐提交校验（防历史测试永久担保）
 *   node scripts/engine-fixture-guard.mjs --staged        # 只看暂存区（pre-commit 用）
 *   node scripts/engine-fixture-guard.mjs --base <ref>    # 指定基线逐提交校验（CI / 本地核对）
 *   node scripts/engine-fixture-guard.mjs --batch         # 显式按单批次区间校验（兼容旧跨提交合并口径）
 *   node scripts/engine-fixture-guard.mjs --head          # HEAD~1...HEAD（单批次）
 *   node scripts/engine-fixture-guard.mjs --json          # 机器可读
 *   node scripts/engine-fixture-guard.mjs --selftest      # 合成仓库正/反例自检（契约 205）
 *   node scripts/engine-fixture-guard.mjs --update-baseline --reason <理由>
 *        把「从哪个提交开始强制」推进到 HEAD（历史提交按存量处理，不被追溯判红）。
 *
 * 棘轮基线（为什么需要）：本门禁落地之前的历史提交里必然有「改适配器没带夹具」的存量，
 * 从 origin/main 起算会把历史债一次性判红，门禁随即被 --no-verify/豁免绕过。故用
 * `scripts/engine-fixture-baseline.json` 记录一个**基线提交**：只有它之后的提交被强制；
 * 基线只许前移（每次 `--update-baseline` 都要写理由），不允许回退。
 *
 * 退出码：0 通过 / 1 违规 / 2 用法或 git 环境错误。
 * 零新增依赖（只用 Node stdlib 与 git CLI）。
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_FILE = 'scripts/engine-fixture-baseline.json';
const WAIVER_KEY = 'Engine-Fixture-Waiver:';

/** 引擎适配器源码路径（`src/main/engine/<engine>/…`，排除测试与夹具目录）。 */
const ENGINE_SOURCE_RE = /^src\/main\/engine\/([a-z0-9-]+)\/(.+)$/u;
const TEST_FILE_RE = /\.(test|spec)\.tsx?$/u;

function git(root, args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** 仓库根（供 selftest 注入临时仓库；生产恒为脚本上一级）。 */
function repoRoot(explicit) {
  if (explicit !== undefined) return explicit;
  return ROOT;
}

/**
 * 统一解析基线引用：显式 `--base` → 棘轮基线文件 → `origin/main`；均无则返回 undefined。
 * 基线提交在浅克隆里可能不存在：退回 `origin/main`，再找不到则 fail-closed 报错。
 */
export function resolveBaseRef(root, base) {
  let ref = base;
  if (ref === undefined) ref = readBaselineBase(root);
  if (ref === undefined) {
    try {
      git(root, ['rev-parse', '--verify', '--quiet', 'origin/main^{commit}']);
      ref = 'origin/main';
    } catch {
      return undefined;
    }
  }
  try {
    git(root, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  } catch {
    try {
      git(root, ['rev-parse', '--verify', '--quiet', 'origin/main^{commit}']);
      ref = 'origin/main';
    } catch {
      throw new Error(`基线 ${ref} 不在本地历史里，且没有 origin/main（CI 请 fetch --unshallow）`);
    }
  }
  return ref;
}

/**
 * 变更文件集。`--staged` 读暂存区（pre-commit）；`--base ref` 读 `ref...HEAD`；
 * 两者都不给时按 `resolveBaseRef` 解析基线，解析不到再退回暂存区。
 */
export function collectChangedFiles({ root, base, staged }) {
  if (staged) {
    const out = git(root, ['diff', '--cached', '--name-only', '--diff-filter=ACMR']);
    return out ? out.split('\n').filter(Boolean) : [];
  }
  const ref = resolveBaseRef(root, base);
  if (ref === undefined) {
    const out = git(root, ['diff', '--cached', '--name-only', '--diff-filter=ACMR']);
    return out ? out.split('\n').filter(Boolean) : [];
  }
  const out = git(root, ['diff', '--name-only', '--diff-filter=ACMR', `${ref}...HEAD`]);
  return out ? out.split('\n').filter(Boolean) : [];
}

/** 从提交信息正文提取 `Engine-Fixture-Waiver:` 行文本。 */
export function extractWaiverFromMessage(message) {
  const line = String(message ?? '')
    .split('\n')
    .map((item) => item.trim())
    .find((item) => item.startsWith(WAIVER_KEY));
  return line ? line.slice(WAIVER_KEY.length).trim() : '';
}

/**
 * 逐提交采集 `<ref>...HEAD` 右侧非合并提交的变更清单与豁免声明。
 * 彻底防止「早期提交改过一次测试，后续裸改源码永久放行」的累计窗口漏洞。
 * 无基线且无 `origin/main` 时返回 `null`（由调用方回退暂存区模式）。
 */
export function collectCommitsInRange({ root, base }) {
  const ref = resolveBaseRef(root, base);
  if (ref === undefined) return null;
  const revOut = git(root, ['rev-list', '--no-merges', '--right-only', '--reverse', `${ref}...HEAD`]);
  const shas = revOut ? revOut.split('\n').map((s) => s.trim()).filter(Boolean) : [];
  return shas.map((sha) => {
    const diffOut = git(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', '--diff-filter=ACMR', sha]);
    const changed = diffOut ? diffOut.split('\n').map((s) => s.trim()).filter(Boolean) : [];
    const message = git(root, ['log', '-1', '--format=%B', sha]);
    const subject = git(root, ['log', '-1', '--format=%s', sha]);
    return {
      sha,
      subject,
      changed,
      waiver: extractWaiverFromMessage(message),
    };
  });
}

/**
 * 真正的引擎目录：`src/main/engine/<name>/` 里**有 `*Adapter.ts`** 才算引擎。
 * 不按目录名猜——`src/main/engine/lifecycle|codec|…` 是共享实现，不是引擎，
 * 用目录名匹配会把它们误判成「某引擎的源码变更」（G3 只约束适配器）。
 */
export function listEngineDirs(root) {
  const base = join(root, 'src', 'main', 'engine');
  let entries;
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    return new Set();
  }
  const engines = new Set();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const files = readdirSync(join(base, entry.name));
      if (files.some((file) => file.endsWith('Adapter.ts'))) engines.add(entry.name);
    } catch {
      /* 读不到的目录不算引擎（fail-closed 由调用方处理） */
    }
  }
  return engines;
}

/** 从变更文件里提取「被修改了源码的引擎」。`knownEngines` 缺省时按目录名接受（仅 selftest 用）。 */
export function enginesWithSourceChanges(changed, knownEngines = undefined) {
  const byEngine = new Map();
  for (const path of changed) {
    if (TEST_FILE_RE.test(path)) continue;
    if (path.includes('/__fixtures__/') || path.includes('/fixtures/')) continue;
    const m = ENGINE_SOURCE_RE.exec(path);
    if (!m) continue;
    const [, engine] = m;
    if (knownEngines !== undefined && !knownEngines.has(engine)) continue;
    const list = byEngine.get(engine) ?? [];
    list.push(path);
    byEngine.set(engine, list);
  }
  return byEngine;
}

/** 允许按引擎 token 认作跨层证据的测试目录（排除了纯 UI 组件目录，防无关样式测试绕过 G3）。 */
const ENGINE_CROSS_LAYER_TEST_DIR_RE =
  /^(?:src\/main\/engine|src\/shared|src\/renderer\/src\/store|mobile\/src\/store)\//u;

function tokenizeIdentifierSegment(segment) {
  return segment
    .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean);
}

function pathHasEngineToken(filePath, engine) {
  const parts = filePath.split('/');
  const targetTokens = engine.toLowerCase().split('-').filter(Boolean);
  if (targetTokens.length === 0) return false;
  if (parts.includes(engine)) return true;
  const base = parts.at(-1) ?? '';
  const tokens = tokenizeIdentifierSegment(base);
  if (targetTokens.length === 1) return tokens.includes(targetTokens[0]);
  for (let i = 0; i <= tokens.length - targetTokens.length; i += 1) {
    if (targetTokens.every((t, idx) => tokens[i + idx] === t)) return true;
  }
  return false;
}

/** 同批变更里是否有该引擎的复现证据（夹具或测试）。 */
export function hasFixtureOrTest(changed, engine) {
  return changed.some((path) => {
    if (path.startsWith(`test/snapshots/${engine}/`)) return true;
    if (!TEST_FILE_RE.test(path)) return false;
    if (path.startsWith(`src/main/engine/${engine}/`)) return true;
    if (path.startsWith('test/')) return pathHasEngineToken(path, engine);
    if (ENGINE_CROSS_LAYER_TEST_DIR_RE.test(path)) return pathHasEngineToken(path, engine);
    return false;
  });
}

/** 读基线提交；文件缺失或字段非法时返回 undefined（由调用方决定回退策略）。 */
export function readBaselineBase(root) {
  try {
    const parsed = JSON.parse(readFileSync(join(root, BASELINE_FILE), 'utf8'));
    return typeof parsed.base === 'string' && parsed.base.trim() !== '' ? parsed.base.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** 把强制起点推进到当前 HEAD（只许前移；写入理由以便追责）。 */
export function writeBaseline(root, reason) {
  const head = git(root, ['rev-parse', 'HEAD']);
  const previous = readBaselineBase(root);
  if (previous !== undefined) {
    // 前移校验：新基线必须是旧基线的后代，否则视为回退（历史债被重新纳入）。
    try {
      git(root, ['merge-base', '--is-ancestor', previous, head]);
    } catch {
      throw new Error(`基线只许前移：${previous} 不是 HEAD 的祖先`);
    }
  }
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(
    join(root, BASELINE_FILE),
    `${JSON.stringify({ base: head, updatedAt: new Date().toISOString().slice(0, 10), reason }, null, 2)}\n`,
    'utf8',
  );
  return head;
}

/** 显式豁免：环境变量优先（仅非 CI 本地应急），其次提交信息 trailer。 */
export function readWaiver({ root, env = process.env }) {
  const fromEnv = String(env.ENGINE_FIXTURE_WAIVER ?? '').trim();
  if (fromEnv) return fromEnv;
  let message = '';
  try {
    message = git(root, ['log', '-1', '--format=%B']);
  } catch {
    return '';
  }
  return extractWaiverFromMessage(message);
}

/** 纯判定：返回违规清单（不在内部抛错，便于 selftest 直接喂合成数据）。 */
export function evaluate({ changed, waiver = '', knownEngines = undefined }) {
  const byEngine = enginesWithSourceChanges(changed, knownEngines);
  const violations = [];
  for (const [engine, files] of [...byEngine].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (hasFixtureOrTest(changed, engine)) continue;
    violations.push({ engine, files: files.sort() });
  }
  return { byEngine, violations, waived: violations.length > 0 && waiver !== '' };
}

/** 逐提交纯判定：每笔未带同批夹具/测试的引擎源码提交独立记账，禁止跨提交借用测试。 */
export function evaluateCommitRange({ commits, envWaiver = '', knownEngines = undefined }) {
  const violations = [];
  const waivedCommits = [];
  for (const commit of commits) {
    const effectiveWaiver = commit.waiver || envWaiver;
    const res = evaluate({
      changed: commit.changed,
      waiver: effectiveWaiver,
      knownEngines,
    });
    if (res.violations.length === 0) continue;
    if (res.waived) {
      waivedCommits.push({
        sha: commit.sha,
        subject: commit.subject,
        waiver: effectiveWaiver,
        violations: res.violations,
      });
    } else {
      violations.push({
        sha: commit.sha,
        subject: commit.subject,
        violations: res.violations,
      });
    }
  }
  return {
    checkedCommits: commits.length,
    violations,
    waivedCommits,
  };
}

export function formatRangeReport({ checkedCommits, violations, waivedCommits }) {
  if (violations.length === 0 && waivedCommits.length === 0) {
    return `[engine-fixture-guard] OK：已逐提交核验 ${checkedCommits} 笔提交，引擎源码变更均带同批复现证据。`;
  }
  const lines = [];
  if (waivedCommits.length > 0) {
    for (const w of waivedCommits) {
      const detail = w.violations.map((v) => `${v.engine}: ${v.files.join(', ')}`).join('；');
      lines.push(`[engine-fixture-guard] 已按显式豁免放行 ${w.sha.slice(0, 8)}（${String(w.waiver).slice(0, 160)}）：${detail}`);
    }
  }
  if (violations.length > 0) {
    lines.push(
      `[engine-fixture-guard] 违规：以下 ${violations.length} 笔提交改了引擎源码但缺同批夹具/测试（G3 逐提交校验）：`,
    );
    for (const c of violations) {
      lines.push(`  * ${c.sha.slice(0, 8)} ${c.subject}`);
      for (const v of c.violations) {
        lines.push(`    · ${v.engine}`);
        lines.push(`        改到：${v.files.join('\n              ')}`);
      }
    }
    lines.push(
      '',
      '补救（任选其一）：',
      '  1. 在同一提交内补录制夹具：test/snapshots/<engine>/<scenario>/（wire.jsonl + expected.json + snapshot.json）；',
      '  2. 在同一提交内补该引擎测试（src/main/engine/<engine>/*.test.ts、test/**/<engine>*，或 src/{main/engine,shared,renderer/src/store}/ 与 mobile/src/store/ 下含该引擎词元的测试）；',
      '  3. 确实无法复现（真人账号 / 纯上游变更）→ 提交信息加一行：',
      '     Engine-Fixture-Waiver: <机制级理由，不是「时间紧」>',
    );
  }
  return lines.join('\n');
}

export function formatReport({ violations, waived }, waiver) {
  if (violations.length === 0) return '[engine-fixture-guard] OK：引擎源码变更都带了同批复现证据。';
  if (waived) {
    return [
      `[engine-fixture-guard] 已按显式豁免放行（${String(waiver).slice(0, 160)}）：`,
      ...violations.map((v) => `  · ${v.engine}: ${v.files.join(', ')}`),
    ].join('\n');
  }
  return [
    '[engine-fixture-guard] 违规：改了引擎源码，但没有同批夹具/测试（G3「没有复现夹具就不许修」）',
    ...violations.map((v) => `  · ${v.engine}\n      改到：${v.files.join('\n            ')}`),
    '',
    '补救（任选其一）：',
    '  1. 把这次问题录成/补成夹具：test/snapshots/<engine>/<scenario>/（wire.jsonl + expected.json + snapshot.json）；',
    '  2. 同批补该引擎的测试（src/main/engine/<engine>/*.test.ts、test/**/<engine>*，或 src/{main/engine,shared,renderer/src/store}/ 与 mobile/src/store/ 下含该引擎词元的测试）；',
    '  3. 确实无法复现（真人账号 / 纯上游变更）→ 提交信息加一行：',
    '     Engine-Fixture-Waiver: <机制级理由，不是「时间紧」>',
  ].join('\n');
}

// ------------------------------------------------------------------- selftest

function initRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-engine-fixture-'));
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'guard@example.test']);
  git(dir, ['config', 'user.name', 'guard']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  const write = (path, body) => {
    mkdirSync(join(dir, path, '..'), { recursive: true });
    writeFileSync(join(dir, path), body);
  };
  write('src/main/engine/kimi/KimiKapAdapter.ts', '// adapter\n');
  write('test/snapshots/kimi/basic-turn/wire.jsonl', '{}\n');
  write('README.md', 'seed\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'seed']);
  return { dir, write };
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

export function runSelftest() {
  const { dir, write } = initRepo();
  try {
    // ① 裸改适配器 → 必须红。
    write('src/main/engine/kimi/KimiKapAdapter.ts', '// adapter v2\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'fix(kimi): 裸改']);
    const base = git(dir, ['rev-parse', 'HEAD~1']);
    const known = () => listEngineDirs(dir);
    let out = evaluate({ changed: collectChangedFiles({ root: dir, base }), knownEngines: known() });
    assert(out.violations.length === 1 && out.violations[0]?.engine === 'kimi', '裸改适配器必须报违规');

    // ② 同批改夹具 → 必须绿。
    write('src/main/engine/kimi/KimiKapAdapter.ts', '// adapter v3\n');
    write('test/snapshots/kimi/basic-turn/expected.json', '{}\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'fix(kimi): 带夹具']);
    out = evaluate({ changed: collectChangedFiles({ root: dir, base: 'HEAD~1' }), knownEngines: known() });
    assert(out.violations.length === 0, '同批带夹具必须放行');

    // ③ 同批补引擎测试 → 必须绿。
    write('src/main/engine/kimi/KimiKapAdapter.ts', '// adapter v4\n');
    write('src/main/engine/kimi/KimiKapAdapter.test.ts', '// test\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'fix(kimi): 带测试']);
    out = evaluate({ changed: collectChangedFiles({ root: dir, base: 'HEAD~1' }), knownEngines: known() });
    assert(out.violations.length === 0, '同批补测试必须放行');

    // ③b test/snapshot/<engine>.replay.test.ts 与跨层 store/codec 测试的 camelCase 词元认作同批证据；
    //     严禁子串误命中（'api' ≠ 'pi'、'prompt' ≠ 'omp'）或纯 UI 组件测试绕过 G3。
    assert(
      hasFixtureOrTest(['test/snapshot/kimi.replay.test.ts'], 'kimi'),
      'test/snapshot/<engine>.replay.test.ts 应匹配对应引擎',
    );
    assert(
      !hasFixtureOrTest(['test/snapshot/api.replay.test.ts'], 'pi'),
      'api.replay.test.ts 不得按子串误放行 pi 引擎',
    );
    assert(
      hasFixtureOrTest(['src/renderer/src/store/chatStore.opencodeCatalog.test.ts'], 'opencode'),
      'store 跨层测试的 camelCase 词元 opencodeCatalog 应匹配 opencode',
    );
    assert(
      hasFixtureOrTest(['src/main/engine/codec/dshCodec.test.ts'], 'dsh'),
      'codec 测试 dshCodec.test.ts 应匹配 dsh',
    );
    assert(
      !hasFixtureOrTest(['src/renderer/src/store/chatStore.apiCatalog.test.ts'], 'pi'),
      'apiCatalog 不得按子串误放行 pi 引擎',
    );
    assert(
      !hasFixtureOrTest(['src/renderer/src/store/chatStore.promptInfo.test.ts'], 'omp'),
      'promptInfo 不得按子串误放行 omp 引擎',
    );
    assert(
      !hasFixtureOrTest(['src/renderer/src/components/OpencodeBadge.test.tsx'], 'opencode'),
      '纯 UI 组件测试不得绕过引擎适配器 G3 夹具要求',
    );

    // ④ 显式豁免（提交信息 trailer）→ 必须绿；且豁免理由要能读出来。
    write('src/main/engine/kimi/KimiKapAdapter.ts', '// adapter v5\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'fix(kimi): 无法复现\n\nEngine-Fixture-Waiver: 上游配额错误只在真人账号出现，已留 compat 指纹']);
    const waiver = readWaiver({ root: dir, env: {} });
    out = evaluate({ changed: collectChangedFiles({ root: dir, base: 'HEAD~1' }), waiver, knownEngines: known() });
    assert(out.violations.length === 1, '豁免不改变违规事实（仍要打印）');
    assert(out.waived === true, '提交信息 trailer 必须被识别为豁免');
    assert(waiver.includes('配额错误'), '豁免理由必须读得到');

    // ⑤ 共享件（src/main/engine/toolCard.ts）不属于任何引擎 → 不报。
    write('src/main/engine/toolCard.ts', '// shared\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'refactor(engine): shared']);
    out = evaluate({ changed: collectChangedFiles({ root: dir, base: 'HEAD~1' }), knownEngines: known() });
    assert(out.violations.length === 0, '共享件变更不应被算作引擎源码变更');

    // ⑤b 非引擎子目录（如 lifecycle/）即使没有 Adapter.ts 也不该被当成引擎。
    write('src/main/engine/lifecycle/toolCardRegistry.ts', '// kernel\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'feat(engine): kernel']);
    out = evaluate({ changed: collectChangedFiles({ root: dir, base: 'HEAD~1' }), knownEngines: listEngineDirs(dir) });
    assert(out.violations.length === 0, 'lifecycle/ 这类共享实现目录不得被当成引擎');

    // ⑥ 棘轮基线：基线之后的裸改要被默认模式抓到；基线前移到该提交后不再追溯。
    writeBaseline(dir, 'selftest：从当前 HEAD 起强制');
    write('src/main/engine/kimi/KimiKapAdapter.ts', '// adapter v6\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'fix(kimi): 基线后裸改']);
    out = evaluate({ changed: collectChangedFiles({ root: dir }) });
    assert(out.violations.length === 1, '基线之后的裸改必须被默认模式抓到');
    writeBaseline(dir, 'selftest：前移到含违规的提交，验证不再追溯');
    out = evaluate({ changed: collectChangedFiles({ root: dir }) });
    assert(out.violations.length === 0, '基线前移后历史提交不应再被判红');
    // 基线回退/非法前移必须被拒：把基线改成一个不在历史里的 sha，前移校验应抛错，且 resolveBaseRef 也不得盲认不存在的 40 位 hex。
    const missingSha = 'deadbeef'.repeat(5);
    let missingRefRejected = false;
    try {
      resolveBaseRef(dir, missingSha);
    } catch {
      missingRefRejected = true;
    }
    assert(missingRefRejected, 'resolveBaseRef 不得把不存在的 40 位 hex SHA 当成有效提交');

    writeFileSync(join(dir, BASELINE_FILE), `${JSON.stringify({ base: '0'.repeat(40) })}\n`, 'utf8');
    let refused = false;
    try {
      writeBaseline(dir, '非法回退');
    } catch {
      refused = true;
    }
    assert(refused, '基线指向非祖先提交时必须拒绝前移');

    // ⑦ 反累计窗口漏洞回归：Commit A 带了测试，后续 Commit B 裸改源码 → 逐提交校验必红（Commit A 不得永久担保 B）；
    // 再追加 Commit C 带 Engine-Fixture-Waiver → C 被记为 waived，而 B 仍被报违规。
    rmSync(join(dir, BASELINE_FILE), { force: true });
    writeBaseline(dir, 'selftest：逐提交防累计窗口起点');
    write('src/main/engine/kimi/KimiKapAdapter.ts', '// adapter v7\n');
    write('src/main/engine/kimi/KimiKapAdapter.test.ts', '// test v7\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'fix(kimi): commit A 带测试']);

    write('src/main/engine/kimi/KimiKapAdapter.ts', '// adapter v8 bare edit\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'fix(kimi): commit B 裸改']);
    const commitB = git(dir, ['rev-parse', 'HEAD']);

    let commits = collectCommitsInRange({ root: dir });
    assert(Array.isArray(commits) && commits.length === 2, `应采集 2 笔提交，实际 ${commits?.length}`);
    let rangeRes = evaluateCommitRange({ commits, knownEngines: known() });
    assert(
      rangeRes.violations.length === 1 &&
        rangeRes.violations[0]?.sha === commitB &&
        rangeRes.violations[0]?.violations[0]?.engine === 'kimi',
      'Commit A 带了测试后，后续 Commit B 裸改源码仍必须在逐提交模式被拦截',
    );

    write('src/main/engine/kimi/KimiKapAdapter.ts', '// adapter v9 waived\n');
    git(dir, ['add', '-A']);
    git(dir, [
      'commit',
      '-q',
      '-m',
      'fix(kimi): commit C 豁免\n\nEngine-Fixture-Waiver: 依赖真人账号复现',
    ]);
    const commitC = git(dir, ['rev-parse', 'HEAD']);
    commits = collectCommitsInRange({ root: dir });
    rangeRes = evaluateCommitRange({ commits, knownEngines: known() });
    assert(
      rangeRes.violations.length === 1 && rangeRes.violations[0]?.sha === commitB,
      'Commit B 未豁免违规必须持续保留',
    );
    assert(
      rangeRes.waivedCommits.length === 1 && rangeRes.waivedCommits[0]?.sha === commitC,
      'Commit C 显式豁免必须只放行 Commit C 自身',
    );

    console.log(
      'engine-fixture-guard selftest：7 组正/反例全部通过（裸改红 / 夹具绿 / 测试绿 / 豁免绿 / 共享件不报 / 基线棘轮 / 逐提交防累计窗口）',
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ----------------------------------------------------------------------- main

function parseArgs(argv) {
  const args = {
    base: undefined,
    staged: false,
    head: false,
    batch: false,
    json: false,
    selftest: false,
    root: undefined,
    updateBaseline: false,
    reason: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--base') {
      args.base = argv[++i];
      if (args.base === undefined || args.base.startsWith('--')) throw new Error('--base 需要 ref');
    } else if (flag === '--staged') args.staged = true;
    else if (flag === '--head') args.head = true;
    else if (flag === '--batch') args.batch = true;
    else if (flag === '--json') args.json = true;
    else if (flag === '--selftest') args.selftest = true;
    else if (flag === '--root') args.root = argv[++i];
    else if (flag === '--update-baseline') args.updateBaseline = true;
    else if (flag === '--reason') {
      args.reason = argv[++i];
      if (args.reason === undefined || args.reason.startsWith('--')) throw new Error('--reason 需要理由');
    }
    else throw new Error(`未知参数：${flag}`);
  }
  if (args.staged && (args.base !== undefined || args.head || args.batch)) {
    throw new Error('--staged 与 --base/--head/--batch 互斥');
  }
  if (args.updateBaseline && (args.reason ?? '').trim() === '') {
    throw new Error('--update-baseline 必须带 --reason <机制级理由>（基线前移要留档）');
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.selftest) {
    runSelftest();
    return 0;
  }
  const root = repoRoot(args.root);
  if (args.updateBaseline) {
    const head = writeBaseline(root, String(args.reason).trim());
    console.log(`[engine-fixture-guard] 基线已前移到 ${head}（${String(args.reason).trim()}）`);
    return 0;
  }
  const knownEngines = listEngineDirs(root);
  if (!args.staged && !args.head && !args.batch) {
    const commits = collectCommitsInRange({ root, base: args.base });
    if (commits !== null) {
      const envWaiver = String(process.env.ENGINE_FIXTURE_WAIVER ?? '').trim();
      const rangeResult = evaluateCommitRange({ commits, envWaiver, knownEngines });
      if (args.json) {
        console.log(JSON.stringify({ mode: 'per-commit', ...rangeResult }, null, 2));
      } else {
        console.log(formatRangeReport(rangeResult));
      }
      return rangeResult.violations.length > 0 ? 1 : 0;
    }
  }
  const base = args.head ? 'HEAD~1' : args.base;
  const changed = collectChangedFiles({ root, base, staged: args.staged });
  const waiver = readWaiver({ root });
  const result = evaluate({ changed, waiver, knownEngines });
  if (args.json) {
    console.log(JSON.stringify({ mode: 'batch', changed, ...result, waiver }, null, 2));
  } else {
    console.log(formatReport(result, waiver));
  }
  return result.violations.length > 0 && !result.waived ? 1 : 0;
}

try {
  process.exitCode = main();
} catch (error) {
  console.error(`engine-fixture-guard: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 2;
}
