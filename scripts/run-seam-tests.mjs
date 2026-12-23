#!/usr/bin/env node
/**
 * run-seam-tests.mjs (`npm run check:seam`) — 改动感知的跨模块接缝回归门禁。
 *
 * 从 `scripts/seam-packs.json` 加载接缝路径表，依据当前相对 `HEAD`（含暂存区、工作区、未跟踪，
 * 显式剔除已删除文件以根治 BP-PROC-006）或 `--base <ref>` / `--files <csv>` 的变更路径，
 * 自动命中受影响接缝包并执行对应 vitest 与门禁脚本。
 *
 * 执行前先 fail-closed 逐一校验所有配置测试路径与脚本的物理存在性（根治 BP-PROC-005 假绿）。
 *
 * 用法：
 *   node scripts/run-seam-tests.mjs                 # 检查相对 HEAD 的变更（含 staged + unstaged + untracked，排除删除）
 *   node scripts/run-seam-tests.mjs --base <ref>    # 检查相对指定基线提交至今的全部变更
 *   node scripts/run-seam-tests.mjs --files a,b     # 指定改动路径列表（逗号分隔）
 *   node scripts/run-seam-tests.mjs --all           # 运行全部接缝包
 *   node scripts/run-seam-tests.mjs --validate-only # 仅校验配置与命中（不执行 vitest）
 *   node scripts/run-seam-tests.mjs --selftest      # 自检（命中 race / 缺失测试路径必红 / 删除文件剔除）
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchSeamPacks } from './land.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SEAM_PACKS_REL = 'scripts/seam-packs.json';
const VITEST_BIN = 'node_modules/vitest/vitest.mjs';

function normalizePosix(p) {
  return String(p ?? '').replace(/\\/gu, '/').replace(/^\.\//u, '');
}

function runGit(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${(res.stderr || res.stdout || '').trim()}`);
  }
  return res.stdout;
}

/**
 * 收集工作区 + 暂存区 + 未跟踪（或相对 baseRef）的新增/修改文件，严格剔除已删除文件（BP-PROC-006）。
 */
export function collectChangedFilesExcludingDeleted(cwd = ROOT, baseRef = 'HEAD') {
  const nonDeleted = new Set();
  const addLines = (out) => {
    for (const line of out.split(/\r?\n/u)) {
      const p = normalizePosix(line.trim());
      if (p && !p.startsWith('.dev/')) nonDeleted.add(p);
    }
  };
  // --diff-filter=d excludes Deleted files even if staged or unstaged.
  addLines(runGit(cwd, ['diff', '--name-only', '--diff-filter=d', baseRef]));
  if (baseRef === 'HEAD') {
    addLines(runGit(cwd, ['diff', '--cached', '--name-only', '--diff-filter=d']));
  }
  addLines(runGit(cwd, ['ls-files', '--others', '--exclude-standard']));

  // Double-guard: also exclude any path explicitly reported in git deleted sets.
  const deleted = new Set();
  for (const line of runGit(cwd, ['ls-files', '--deleted']).split(/\r?\n/u)) {
    const p = normalizePosix(line.trim());
    if (p) deleted.add(p);
  }
  for (const line of runGit(cwd, ['diff', '--cached', '--name-only', '--diff-filter=D']).split(/\r?\n/u)) {
    const p = normalizePosix(line.trim());
    if (p) deleted.add(p);
  }
  return [...nonDeleted].filter((p) => !deleted.has(p)).sort();
}

export function loadSeamPacksConfig(cwd = ROOT, configRel = SEAM_PACKS_REL) {
  const abs = path.join(cwd, configRel);
  if (!existsSync(abs)) {
    throw new Error(`[check:seam] 缺少配置文件：${configRel}`);
  }
  const parsed = JSON.parse(readFileSync(abs, 'utf8'));
  const packs = Array.isArray(parsed?.packs) ? parsed.packs : [];
  if (packs.length === 0) {
    throw new Error(`[check:seam] ${configRel} 中 packs 为空`);
  }
  return parsed;
}

/** Fail-closed 检查所有接缝包的 vitest / scripts 物理文件存在（BP-PROC-005）。 */
export function validateSeamPackPaths(cwd = ROOT, config) {
  const missing = [];
  for (const pack of config.packs ?? []) {
    for (const vt of pack.vitest ?? []) {
      const abs = path.join(cwd, vt);
      if (!existsSync(abs)) missing.push(`${pack.id} -> vitest:${vt}`);
    }
    for (const sc of pack.scripts ?? []) {
      const abs = path.join(cwd, sc);
      if (!existsSync(abs)) missing.push(`${pack.id} -> script:${sc}`);
    }
    for (const e2e of pack.e2e ?? []) {
      const abs = path.join(cwd, e2e);
      if (!existsSync(abs)) missing.push(`${pack.id} -> e2e:${e2e}`);
    }
  }
  if (missing.length > 0) {
    throw new Error(`[check:seam] fail-closed：以下接缝测试或脚本在磁盘上不存在：\n  - ${missing.join('\n  - ')}`);
  }
}

export function planSeamExecution(changedFiles, config, { all = false } = {}) {
  const matched = all
    ? (config.packs ?? []).map((p) => ({ ...p, hits: ['--all'] }))
    : matchSeamPacks(changedFiles, config);
  const vitestTargets = [...new Set(matched.flatMap((p) => p.vitest ?? []))];
  const scriptTargets = [...new Set(matched.flatMap((p) => p.scripts ?? []))];
  const e2eTargets = [...new Set(matched.flatMap((p) => p.e2e ?? []))];
  return { matched, vitestTargets, scriptTargets, e2eTargets };
}

function runSelftest() {
  const config = loadSeamPacksConfig(ROOT);
  validateSeamPackPaths(ROOT, config);
  if ((config.packs ?? []).length < 7) {
    throw new Error(`[check:seam --selftest] seam-packs.json 接缝包数量应 >= 7，实际 ${(config.packs ?? []).length}`);
  }

  // 1) 正例：任意 race 文件改动必须命中 race-cross-end
  const racePlan = planSeamExecution(['src/main/race/RaceManager.ts'], config);
  if (!racePlan.matched.some((p) => p.id === 'race-cross-end')) {
    throw new Error('[check:seam --selftest] 修改 src/main/race/RaceManager.ts 未命中 race-cross-end');
  }
  if (!planSeamExecution(['src/shared/topRailsRegistry.ts'], config).matched.some((p) => p.id === 'top-rails-composer')) {
    throw new Error('[check:seam --selftest] 修改 src/shared/topRailsRegistry.ts 未命中 top-rails-composer');
  }
  const adapterPlan = planSeamExecution(['src/main/engine/claude/ClaudeAdapter.ts'], config);
  if (!adapterPlan.matched.some((p) => p.id === 'engine-pipeline-conformance')) {
    throw new Error('[check:seam --selftest] 修改 ClaudeAdapter.ts 未命中 engine-pipeline-conformance');
  }
  const portPlan = planSeamExecution(['src/main/app/sessionPort.ts'], config);
  for (const id of ['session-coordinators', 'engine-pipeline-conformance']) {
    if (!portPlan.matched.some((p) => p.id === id)) {
      throw new Error(`[check:seam --selftest] 修改 sessionPort.ts 未同时命中 ${id}`);
    }
  }
  for (const trigger of [
    'src/shared/sessionTree.ts',
    'src/renderer/src/components/sidebar/sidebarModel.ts',
    'mobile/src/components/sessionTree.tsx',
    'mobile/src/components/AtSessionSheet.tsx',
  ]) {
    const treePlan = planSeamExecution([trigger], config);
    if (!treePlan.matched.some((p) => p.id === 'session-tree-geometry')) {
      throw new Error(`[check:seam --selftest] 修改 ${trigger} 未命中 session-tree-geometry`);
    }
    for (const reqTest of [
      'src/shared/sessionTree.test.ts',
      'src/shared/sessionLinkTree.test.ts',
      'src/renderer/src/components/sidebar/sidebarModel.test.ts',
      'src/renderer/src/components/Sidebar.arrange.test.tsx',
      'src/renderer/src/components/ScheduledView.boundTree.test.tsx',
      'src/renderer/src/components/cron/SessionPickerModal.test.tsx',
      'src/renderer/src/components/sessionLink/sessionLinkUi.test.tsx',
      'mobile/src/components/sessionTree.test.ts',
      'mobile/src/components/sessionTree.rail.test.tsx',
      'mobile/src/components/SessionCard.branch.test.tsx',
      'mobile/src/components/cron/SessionPickerSheet.test.tsx',
      'mobile/src/components/CronSheet.boundTree.test.tsx',
    ]) {
      if (!treePlan.vitestTargets.includes(reqTest)) {
        throw new Error(`[check:seam --selftest] session-tree-geometry 缺少跨消费者回归：${reqTest}`);
      }
    }
  }
  if (planSeamExecution(['src/main/usage/pricing.ts'], config).matched.some((p) => p.id === 'session-tree-geometry')) {
    throw new Error('[check:seam --selftest] 无关文件 src/main/usage/pricing.ts 不应误命中 session-tree-geometry');
  }
  for (const trigger of [
    'mobile/src/components/ConfirmDialog.tsx',
    'src/renderer/src/components/OverlaySurface.tsx',
    'src/renderer/src/components/ColumnOverlay.tsx',
    'src/renderer/src/components/PopoverSurface.tsx',
    'src/renderer/src/components/ConfirmActionDialog.tsx',
    'src/renderer/src/components/TrustDialog.tsx',
    'src/renderer/src/components/WebPermissionDialog.tsx',
    'src/renderer/src/components/WebSendConfirmDialog.tsx',
    'src/renderer/src/components/WorktreeDeleteDialog.tsx',
    'src/renderer/src/components/composer/PromptEditorDialog.tsx',
    'src/renderer/src/hooks/useEscClose.ts',
    'src/renderer/src/shortcuts.ts',
    'src/renderer/src/components/ArchivedView.tsx',
    'src/renderer/src/components/ScheduledView.tsx',
    'scripts/z-layer-guard.mjs',
  ]) {
    const overlayPlan = planSeamExecution([trigger], config);
    if (!overlayPlan.matched.some((p) => p.id === 'overlay-z-layer')) {
      throw new Error(`[check:seam --selftest] 修改 ${trigger} 未命中 overlay-z-layer`);
    }
    for (const reqTest of [
      'src/renderer/src/layers/layerContract.test.ts',
      'src/renderer/src/layers/useEscClose.test.tsx',
      'src/renderer/src/layers/crossTreeConfirm.test.tsx',
      'mobile/src/layers/overlayStack.test.tsx',
      'scripts/z-layer-guard.test.ts',
    ]) {
      if (!overlayPlan.vitestTargets.includes(reqTest)) {
        throw new Error(`[check:seam --selftest] overlay-z-layer 缺少行为回归：${reqTest}`);
      }
    }
    if (!overlayPlan.scriptTargets.includes('scripts/z-layer-guard.mjs')) {
      throw new Error('[check:seam --selftest] overlay-z-layer 缺少 z-layer-guard.mjs');
    }
  }
  if (planSeamExecution(['src/main/usage/pricing.ts'], config).matched.some((p) => p.id === 'overlay-z-layer')) {
    throw new Error('[check:seam --selftest] 无关文件 src/main/usage/pricing.ts 不应误命中 overlay-z-layer');
  }
  for (const trigger of [
    'src/shared/composerLayout.ts',
    'src/renderer/src/components/SettingsComposer.tsx',
    'mobile/src/pages/SettingsPage.tsx',
    'mobile/src/components/settings/ComposerLayoutSettings.tsx',
    'mobile/src/pages/session/SessionComposerFooter.tsx',
  ]) {
    const composerPlan = planSeamExecution([trigger], config);
    if (
      !composerPlan.matched.some((p) => p.id === 'top-rails-composer') ||
      !composerPlan.vitestTargets.includes('src/shared/composerLayout.test.ts') ||
      !composerPlan.vitestTargets.includes('mobile/src/pages/session/useSessionComposerLayout.test.ts')
    ) {
      throw new Error(`[check:seam --selftest] 修改 ${trigger} 未命中 top-rails-composer 及其双端布局回归`);
    }
  }
  const harnessPack = config.packs.find((pack) => pack.id === 'dev-harness-e2e');
  const harnessPlan = planSeamExecution(['src/main/devHarness/server.ts'], config);
  if (!harnessPack || harnessPack.e2e?.length === 0 || !harnessPlan.e2eTargets.includes('test/e2e/scenarios/session.scenario.ts')) {
    throw new Error('[check:seam --selftest] dev-harness-e2e 必须暴露独立 e2e 目标且命中真实场景');
  }
  const certPlan = planSeamExecution(['src/shared/engineCertification.ts'], config);
  if (
    !certPlan.matched.some((p) => p.id === 'engine-pipeline-conformance') ||
    !certPlan.scriptTargets.includes('scripts/engine-onboard-inventory.mjs') ||
    !certPlan.scriptTargets.includes('scripts/engine-compatibility-guard.mjs')
  ) {
    throw new Error('[check:seam --selftest] 修改 engineCertification.ts 未命中引擎注册/兼容性守卫');
  }
  // M5 防双倍爆炸：dshCodec.ts 只命中 engine-pipeline-conformance，不重复拖进 usage-pricing-rollup 24 个算价单测
  const codecPlan = planSeamExecution(['src/main/engine/codec/dshCodec.ts'], config);
  if (
    !codecPlan.matched.some((p) => p.id === 'engine-pipeline-conformance') ||
    !codecPlan.vitestTargets.includes('src/main/engine/compactionHistory.test.ts') ||
    !codecPlan.vitestTargets.includes('src/main/engine/codec/dshCodec.test.ts') ||
    !codecPlan.vitestTargets.includes('src/main/engine/codec/opencodeCodec.test.ts')
  ) {
    throw new Error('[check:seam --selftest] 修改 dshCodec.ts 未命中 engine-pipeline-conformance 记账回归');
  }
  if (codecPlan.matched.some((p) => p.id === 'usage-pricing-rollup')) {
    throw new Error('[check:seam --selftest] 修改 dshCodec.ts 不应双倍命中 usage-pricing-rollup');
  }
  for (const trigger of [
    'src/shared/engineCertification.ts',
    'test/snapshots/pi/basic-turn/snapshot.json',
    'scripts/engine-scenario-coverage.json',
  ]) {
    const covPlan = planSeamExecution([trigger], config);
    if (
      !covPlan.matched.some((p) => p.id === 'engine-scenario-coverage') ||
      !covPlan.vitestTargets.includes('test/engineScenarioCoverageTable.test.ts')
    ) {
      throw new Error(`[check:seam --selftest] 修改 ${trigger} 未命中 engine-scenario-coverage 及其新鲜度测试`);
    }
  }
  if (planSeamExecution(['src/main/usage/pricing.ts'], config).matched.some((p) => p.id === 'engine-scenario-coverage')) {
    throw new Error('[check:seam --selftest] 无关文件 src/main/usage/pricing.ts 不应误命中 engine-scenario-coverage');
  }
  for (const trigger of [
    'src/main/browser/screenshotTool.ts',
    'src/main/browser/screenshotProvenance.ts',
    'src/main/browser/payloadSpill.ts',
    'src/main/browser/pageEnvironment.ts',
  ]) {
    const browserPlan = planSeamExecution([trigger], config);
    if (
      !browserPlan.matched.some((p) => p.id === 'browser-evidence-tools') ||
      !browserPlan.vitestTargets.includes('src/main/browser/payloadSpill.test.ts') ||
      !browserPlan.scriptTargets.includes('scripts/perf-hygiene-guard.mjs')
    ) {
      throw new Error(`[check:seam --selftest] 修改 ${trigger} 未命中 browser-evidence-tools 及其性能卫生守卫`);
    }
  }
  if (planSeamExecution(['src/main/usage/pricing.ts'], config).matched.some((p) => p.id === 'browser-evidence-tools')) {
    throw new Error('[check:seam --selftest] 无关文件 src/main/usage/pricing.ts 不应误命中 browser-evidence-tools');
  }

  // 2) 反例（BP-PROC-005）：指向不存在的测试文件必须 fail-closed 报错
  let missingThrew = false;
  try {
    validateSeamPackPaths(ROOT, {
      packs: [{ id: 'broken-pack', patterns: ['src/**'], vitest: ['test/__nonexistent_seam_test__.test.ts'], scripts: [] }],
    });
  } catch (err) {
    missingThrew = String(err.message).includes('__nonexistent_seam_test__.test.ts');
  }
  if (!missingThrew) {
    throw new Error('[check:seam --selftest] 配置指向不存在测试文件时未返回错误');
  }
  let missingE2eThrew = false;
  try {
    validateSeamPackPaths(ROOT, {
      packs: [{ id: 'broken-e2e-pack', patterns: ['src/**'], vitest: [], scripts: [], e2e: ['test/e2e/__nonexistent__.scenario.ts'] }],
    });
  } catch (err) {
    missingE2eThrew = String(err.message).includes('__nonexistent__.scenario.ts');
  }
  if (!missingE2eThrew) {
    throw new Error('[check:seam --selftest] 配置指向不存在 E2E 文件时未返回错误');
  }

  // 3) 反例（BP-PROC-006）：临时 git 仓内删除未提交文件 + 修改已存在文件 → 删除文件必须被剔除
  const tmpRepo = mkdtempSync(path.join(os.tmpdir(), 'cs-seam-selftest-'));
  try {
    runGit(tmpRepo, ['init']);
    runGit(tmpRepo, ['config', 'user.email', 'selftest@cyberslots.local']);
    runGit(tmpRepo, ['config', 'user.name', 'Selftest']);
    mkdirSync(path.join(tmpRepo, 'src/main/race'), { recursive: true });
    writeFileSync(path.join(tmpRepo, 'src/main/race/kept.ts'), 'export const kept = 1;\n');
    writeFileSync(path.join(tmpRepo, 'src/main/race/removed.ts'), 'export const removed = 1;\n');
    runGit(tmpRepo, ['add', '.']);
    runGit(tmpRepo, ['commit', '-m', 'init']);

    writeFileSync(path.join(tmpRepo, 'src/main/race/kept.ts'), 'export const kept = 2;\n');
    rmSync(path.join(tmpRepo, 'src/main/race/removed.ts'));
    const changed = collectChangedFilesExcludingDeleted(tmpRepo, 'HEAD');
    if (changed.includes('src/main/race/removed.ts')) {
      throw new Error('[check:seam --selftest] 未提交的已删文件未从变更列表中剔除');
    }
    if (!changed.includes('src/main/race/kept.ts')) {
      throw new Error('[check:seam --selftest] 已修改文件遗漏');
    }
  } finally {
    rmSync(tmpRepo, { recursive: true, force: true });
  }

  console.log(`[check:seam] selftest OK（${config.packs.length} 个接缝包物理校验通过 + race 命中 + BP-PROC-005 缺失阻断 + BP-PROC-006 删文件剔除）`);
}

function main(argv = process.argv.slice(2)) {
  if (argv.includes('--selftest')) {
    runSelftest();
    return;
  }
  const validateOnly = argv.includes('--validate-only');
  const all = argv.includes('--all');
  const baseIdx = argv.indexOf('--base');
  const baseRef = baseIdx >= 0 && argv[baseIdx + 1] ? argv[baseIdx + 1] : 'HEAD';
  const filesIdx = argv.indexOf('--files');
  const explicitFiles = filesIdx >= 0 && argv[filesIdx + 1]
    ? argv[filesIdx + 1].split(',').map((s) => normalizePosix(s.trim())).filter(Boolean)
    : null;

  const config = loadSeamPacksConfig(ROOT);
  validateSeamPackPaths(ROOT, config);
  if (validateOnly) {
    console.log(`[check:seam] validate OK（${config.packs.length} 个接缝包全部路径存在）`);
    return;
  }

  const changedFiles = explicitFiles ?? collectChangedFilesExcludingDeleted(ROOT, baseRef);
  if (!all && changedFiles.length === 0) {
    console.log(`[check:seam] 相对 ${baseRef} 无新增/修改文件（已检验 ${config.packs.length} 包配置完整），跳过。`);
    return;
  }

  const plan = planSeamExecution(changedFiles, config, { all });
  if (plan.matched.length === 0) {
    console.log(`[check:seam] 变更 ${changedFiles.length} 个文件未命中接缝包（${config.packs.length} 包已校验），跳过。`);
    return;
  }

  console.log(`[check:seam] 命中 ${plan.matched.length} 个接缝包：${plan.matched.map((p) => p.id).join(', ')}`);
  if (plan.vitestTargets.length > 0) {
    if (!existsSync(path.join(ROOT, VITEST_BIN))) {
      throw new Error(`[check:seam] 缺少 ${VITEST_BIN}`);
    }
    const res = spawnSync(
      process.execPath,
      [VITEST_BIN, 'run', '--passWithNoTests', ...plan.vitestTargets],
      { cwd: ROOT, stdio: 'inherit', windowsHide: true },
    );
    if (res.status !== 0) process.exit(res.status ?? 1);
  }
  if (plan.e2eTargets.length > 0) {
    if (!argv.includes('--e2e')) {
      console.log(`[check:seam] ${plan.e2eTargets.length} 个活体 E2E 目标已命中但未启动（默认不启动 Electron；显式加 --e2e 才执行）。`);
    } else {
      const res = spawnSync(
        process.execPath,
        [VITEST_BIN, 'run', '--config', 'vitest.e2e.config.ts', ...plan.e2eTargets],
        { cwd: ROOT, stdio: 'inherit', windowsHide: true },
      );
      if (res.status !== 0) process.exit(res.status ?? 1);
    }
  }
  for (const scriptRel of plan.scriptTargets) {
    const res = spawnSync(process.execPath, [scriptRel], { cwd: ROOT, stdio: 'inherit', windowsHide: true });
    if (res.status !== 0) process.exit(res.status ?? 1);
  }
  console.log(`[check:seam] OK（vitest ${plan.vitestTargets.length} 项 + scripts ${plan.scriptTargets.length} 项全绿；e2e ${plan.e2eTargets.length} 个目标${argv.includes('--e2e') ? '已执行' : '未启动'}）`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
