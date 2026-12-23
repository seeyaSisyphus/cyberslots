#!/usr/bin/env node
/**
 * run-gates.mjs — 门禁调度器（DAG）。
 *
 * 为什么需要调度器：门禁一旦超过五六个，`npm run a && npm run b && ...` 这种串行链
 * 就有三个具体问题 ——
 *   1. **慢**：互不依赖的门禁（类型检查 / 单测 / lint）本可并发，串行链让总时长等于
 *      各自之和；CI 上这是每次 PR 都付的钱。
 *   2. **信号糊**：`&&` 链在第一个失败处停住，后面的门禁根本没跑 —— 于是「这次 PR
 *      有几个问题」永远答不出来，只能修一个推一次。
 *   3. **口径分叉**：CI 里写一遍 job 依赖，本地 package.json 里再写一遍串行链，
 *      两处必然漂移（本地绿、CI 红，或反过来）。
 * 调度器把「依赖关系」变成**一份**声明：本地与 CI 都读它，口径不可能分叉。
 *
 * DAG 模型（移植 dsh 的 run-gates）：
 *   - `needs`        —— 硬依赖：前驱失败则本门禁**跳过**（不跑没有意义的检查）
 *   - `after`        —— 软顺序：只要求「排在其后」，前驱失败也照跑（用于抢资源/日志顺序）
 *   - `allowFailure` —— 允许失败：结果照报但不让整批变红（灰度期用）
 *   - `failFast`     —— 首个失败即取消未启动的门禁（默认开；CI 里能省大量时间）
 *   - `concurrency`  —— 并发度上限（默认取 CPU 数，避免把 8 核机跑成假红）
 *
 * 命令：
 *   node scripts/run-gates.mjs <aggregate> [...]   # 跑一个或多个聚合
 *   node scripts/run-gates.mjs --list              # 列出聚合与门禁依赖图
 *   node scripts/run-gates.mjs --selftest          # 合成反例自检（证明 DAG 语义真生效）
 *
 * 聚合名与 CI lane 一一对应（见 .github/workflows/ci.yml）：
 *   ci-static    → 类型/AST/文档/卫生/lint（不需要跑起来就能判的问题）
 *   ci-behavior  → 全量单测
 *   ci-coverage  → 覆盖率棘轮
 *   ci-all       → 以上全部
 *
 * 纪律：本脚本只负责**编排与汇总**，不实现任何判据 —— 每条门禁都是既有脚本，
 * 这样门禁本身仍可单独运行与单独自检。
 */
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const VITEST_ENTRY = 'node_modules/vitest/vitest.mjs';

const SHARED_CORE_PATH_PATTERNS = [
  /^src\/main\/engine\/(?:ir|lifecycle|acp|session|runtimeWire|codec)\//u,
  /^src\/main\/engine\/(?:engineRegistry|SessionManager|EngineAdapter|turnInvariantLedger|turnInvariantMonitor|modelContextWindow|documentPolicy|engineCompat|cliVersionProbe|cliSpawnSpec|nativeContinue|changeTracker|toolCard)\.ts$/u,
  /^src\/shared\/domain\/(?:engine|session|usage|worktree|tower|settings|ui)\.ts$/u,
  /^src\/shared\/(?:engineCapabilities|engineTiers|engineEventOwnership|engineCertification|engineModelCatalog|types|messageFold)\.ts$/u,
  /^test\/(?:helpers\/engineCompatibility\/|snapshot\/replay\.ts$|snapshot\/replayRoot\.test\.ts$|conformance\/(?:capability|lifecycle|invariantMonitor)|engineParity|engineCapabilities|engineCapabilityEmitParity|engineCertification|engineScenario)/u,
];

function readEngineTiers(root = ROOT) {
  const source = readFileSync(join(root, 'src', 'shared', 'engineTiers.ts'), 'utf8');
  const block = /export const ENGINE_TIER[^=]*=\s*Object\.freeze\(\{([\s\S]*?)\}\)/u.exec(source);
  if (!block) throw new Error('无法从 src/shared/engineTiers.ts 解析 ENGINE_TIER');
  const tiers = new Map();
  for (const m of block[1].matchAll(/([a-z0-9-]+)\s*:\s*(1|2)\b/gu)) {
    tiers.set(m[1], Number(m[2]));
  }
  if (tiers.size === 0) throw new Error('ENGINE_TIER 解析结果为空');
  return tiers;
}

function isSharedCoreEnginePath(rel) {
  return SHARED_CORE_PATH_PATTERNS.some((re) => re.test(rel));
}

function engineFromPath(rel, knownEngines) {
  const srcMatch = /^src\/main\/engine\/([a-z0-9-]+)\//u.exec(rel);
  if (srcMatch && knownEngines.has(srcMatch[1])) return srcMatch[1];
  const snapDirMatch = /^test\/snapshots\/([a-z0-9-]+)\//u.exec(rel);
  if (snapDirMatch && knownEngines.has(snapDirMatch[1])) return snapDirMatch[1];
  const replayMatch = /^test\/snapshot\/([a-z0-9-]+)(?:\.[^/]+)?\.replay\.test\.ts$/u.exec(rel);
  if (replayMatch && knownEngines.has(replayMatch[1])) return replayMatch[1];
  if (/^test\/pi(?:Snapshot\.replay|[A-Z][^/]*)\.test\.ts$/u.test(rel) && knownEngines.has('pi')) return 'pi';
  const confMatch = /^test\/conformance\/(?:publicPipeline|engineCompatibility)\.([a-z0-9-]+)\.test\.ts$/u.exec(rel);
  if (confMatch && knownEngines.has(confMatch[1])) return confMatch[1];
  return null;
}

function detectGitChangedFiles(root = ROOT) {
  const runGit = (args) =>
    execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const statusOut = runGit(['status', '--porcelain']);
    const working = [];
    for (const rawLine of statusOut.split('\n')) {
      const line = rawLine.trimEnd();
      if (!line) continue;
      let filePart = line.slice(3).trim();
      if (filePart.includes(' -> ')) filePart = filePart.split(' -> ').pop().trim();
      if (filePart.startsWith('"') && filePart.endsWith('"')) filePart = filePart.slice(1, -1);
      const posix = filePart.replace(/\\/gu, '/');
      if (!posix || posix.startsWith('.dev/')) continue;
      working.push(posix);
    }
    if (working.length > 0) return [...new Set(working)].sort();
    for (const baseRef of ['origin/main', 'main', 'HEAD~1']) {
      try {
        runGit(['rev-parse', '--verify', '--quiet', baseRef]);
        const range = baseRef === 'HEAD~1' ? 'HEAD~1..HEAD' : `${baseRef}...HEAD`;
        const diffOut = runGit(['diff', '--name-only', range]);
        const files = diffOut
          .split('\n')
          .map((s) => s.trim().replace(/\\/gu, '/'))
          .filter((s) => s && !s.startsWith('.dev/'));
        return [...new Set(files)].sort();
      } catch {
        /* 尝试下一个基准 ref */
      }
    }
    return [];
  } catch {
    return [];
  }
}

function classifyEngineUpgradeScope({ engine, changedFiles = [], tiers }) {
  if (engine !== undefined) {
    if (!tiers.has(engine)) {
      throw new Error(`未知引擎：${engine}（可用：${[...tiers.keys()].join(', ')}）`);
    }
    return {
      mode: 'single-engine',
      engines: [engine],
      tier: tiers.get(engine),
      reason: `显式 --engine ${engine}`,
      sharedCoreTouched: changedFiles.some(isSharedCoreEnginePath),
      sharedCoreHits: changedFiles.filter(isSharedCoreEnginePath),
      touchedEngines: [engine],
    };
  }
  const sharedCoreHits = changedFiles.filter(isSharedCoreEnginePath);
  const touchedEngines = [...new Set(changedFiles.map((f) => engineFromPath(f, tiers)).filter(Boolean))].sort();
  if (sharedCoreHits.length === 0 && touchedEngines.length === 1) {
    const target = touchedEngines[0];
    return {
      mode: 'single-engine',
      engines: [target],
      tier: tiers.get(target),
      reason: `变更仅涉及单引擎（${target}）`,
      sharedCoreTouched: false,
      sharedCoreHits: [],
      touchedEngines,
    };
  }
  const reason = sharedCoreHits.length
    ? `检测到共享核变更（${sharedCoreHits.slice(0, 3).join(', ')}${sharedCoreHits.length > 3 ? ' 等' : ''}）`
    : touchedEngines.length > 1
      ? `检测到多引擎变更（${touchedEngines.join(', ')}）`
      : '未命中单引擎隔离边界（触发全 9 引擎全量）';
  return {
    mode: 'shared-core',
    engines: [...tiers.keys()],
    tier: null,
    reason,
    sharedCoreTouched: sharedCoreHits.length > 0,
    sharedCoreHits,
    touchedEngines,
  };
}

function engineTargetTestFiles(engine, exists = (rel) => existsSync(join(ROOT, rel))) {
  const decoder = [`src/main/engine/${engine}/${engine}WireDecoder.test.ts`].filter(exists);
  const replay = [
    `test/snapshot/${engine}.replay.test.ts`,
    `test/snapshot/${engine}.appServer.replay.test.ts`,
    `test/${engine}Snapshot.replay.test.ts`,
  ].filter(exists);
  const conformance = [
    `test/conformance/publicPipeline.${engine}.test.ts`,
    `test/conformance/engineCompatibility.${engine}.test.ts`,
  ].filter(exists);
  return { decoder, replay, conformance };
}

function buildEngineUpgradeGates({ scope, tiers, afterGate, exists = (rel) => existsSync(join(ROOT, rel)) }) {
  const after = afterGate ? [afterGate] : undefined;
  const extraGates = {};
  const extraGateNames = [];
  if (scope.mode === 'single-engine') {
    const target = scope.engines[0];
    const tier = scope.tier ?? tiers.get(target);
    const files = engineTargetTestFiles(target, exists);
    if (files.decoder.length > 0) {
      extraGates['engine-upgrade:decoder'] = {
        label: `单引擎 Wire Decoder 单测（${target}）`,
        cmd: process.execPath,
        args: [VITEST_ENTRY, 'run', ...files.decoder],
        ...(after ? { after } : {}),
      };
      extraGateNames.push('engine-upgrade:decoder');
    }
    const replayFiles = [...files.replay, ...files.conformance];
    if (replayFiles.length > 0) {
      extraGates['engine-upgrade:replay'] = {
        label: `单引擎 EngineTestDriver 回放与管道一致性（${target}）`,
        cmd: process.execPath,
        args: [VITEST_ENTRY, 'run', ...replayFiles],
        ...(after ? { after } : {}),
      };
      extraGateNames.push('engine-upgrade:replay');
    }
    extraGates['engine-upgrade:smoke'] = {
      label: `单引擎生产装配冒烟（${target} · SessionManager.buildAdapter）`,
      cmd: process.execPath,
      args: [VITEST_ENTRY, 'run', 'test/snapshot/productionComposition.smoke.test.ts', '-t', `${target} · `],
      ...(after ? { after } : {}),
    };
    extraGateNames.push('engine-upgrade:smoke');

    const invariantFiles = [
      'test/conformance/invariantMonitor.test.ts',
      'test/engineCertification.snapshots.test.ts',
      'test/engineTiers.test.ts',
      'test/engineScenarioCoverage.test.ts',
      ...(tier === 1
        ? [
            'test/engineCapabilities.test.ts',
            'test/engineCapabilityEmitParity.test.ts',
            'test/conformance/capability.conformance.test.ts',
            'test/conformance/capability.subagentCard.test.ts',
            'test/conformance/lifecycle.conformance.test.ts',
          ]
        : []),
    ].filter(exists);
    if (invariantFiles.length > 0) {
      extraGates['engine-upgrade:invariants'] = {
        label: `Tier ${tier} 定向一致性与不变量检查（${target}）`,
        cmd: process.execPath,
        args: [VITEST_ENTRY, 'run', ...invariantFiles],
        ...(after ? { after } : {}),
      };
      extraGateNames.push('engine-upgrade:invariants');
    }
    return { extraGates, extraGateNames };
  }

  const allEngines = [...tiers.keys()];
  const allDecoders = [];
  const allConformance = [];
  for (const e of allEngines) {
    const f = engineTargetTestFiles(e, exists);
    allDecoders.push(...f.decoder);
    allConformance.push(...f.conformance);
  }
  const coreUnitTests = [
    ...allDecoders,
    'src/main/engine/ir/ir.test.ts',
    'src/main/engine/engineAdapterFacet.test.ts',
    'src/main/engine/engineEventOwnership.test.ts',
    'src/main/engine/SessionManager.contract448.test.ts',
    'src/main/engine/session/sessionCoordinators.unit.test.ts',
  ].filter(exists);
  if (coreUnitTests.length > 0) {
    extraGates['engine-upgrade:decoders-core'] = {
      label: `全 9 引擎 Wire Decoder + 共享核单测（${coreUnitTests.length} 文件）`,
      cmd: process.execPath,
      args: [VITEST_ENTRY, 'run', ...coreUnitTests],
      ...(after ? { after } : {}),
    };
    extraGateNames.push('engine-upgrade:decoders-core');
  }

  const fullReplayTargets = ['test/snapshot', 'test/piSnapshot.replay.test.ts'].filter(exists);
  if (fullReplayTargets.length > 0) {
    extraGates['engine-upgrade:replay-all9'] = {
      label: '跨 9 引擎全量回放 + 全部生产装配冒烟',
      cmd: process.execPath,
      args: [VITEST_ENTRY, 'run', ...fullReplayTargets],
      ...(after ? { after } : {}),
    };
    extraGateNames.push('engine-upgrade:replay-all9');
  }

  const fullMatrixTests = [
    'test/engineParity.test.ts',
    'test/engineCapabilities.test.ts',
    'test/engineCapabilityEmitParity.test.ts',
    'test/engineCertification.snapshots.test.ts',
    'test/engineScenarioMatrix.test.ts',
    'test/engineScenarioCoverage.test.ts',
    'test/engineTiers.test.ts',
    'test/conformance/capability.conformance.test.ts',
    'test/conformance/capability.subagentCard.test.ts',
    'test/conformance/lifecycle.conformance.test.ts',
    'test/conformance/invariantMonitor.test.ts',
    ...allConformance,
  ].filter(exists);
  if (fullMatrixTests.length > 0) {
    extraGates['engine-upgrade:contracts-full'] = {
      label: `完整 9 引擎契约矩阵与不变量（${fullMatrixTests.length} 文件）`,
      cmd: process.execPath,
      args: [VITEST_ENTRY, 'run', ...fullMatrixTests],
      ...(after ? { after } : {}),
    };
    extraGateNames.push('engine-upgrade:contracts-full');
  }
  return { extraGates, extraGateNames };
}

/** 一条门禁。`cmd`/`args` 直接给出，不解析 shell 字符串（跨平台无歧义）。 */
const GATES = {
  typecheck: {
    label: '类型检查（tsc + AST/文档守卫链）',
    cmd: process.execPath,
    args: ['node_modules/typescript/bin/tsc', '--noEmit', '-p', 'tsconfig.node.json', '--composite', 'false'],
  },
  'typecheck:web': {
    label: '类型检查 web + hooks/airspace/reuse/ui/arch-budget/agents-md/notes/rpc-wire 守卫',
    cmd: 'npm',
    args: ['run', 'typecheck:web'],
    needs: ['typecheck'],
  },
  'typecheck:mobile': {
    label: '类型检查 mobile',
    cmd: 'npm',
    args: ['run', 'typecheck:mobile'],
  },
  // test/ 不在 tsconfig.web.json / mobile/tsconfig.json 的 include 面内（契约 P2-3）：
  // 新增的 stream-kernel 守卫只经 esbuild 转译，类型错误永远不会被默认 typecheck 逮到。
  // 独立配置 test/tsconfig.json 只把这两个守卫纳入 tsc，故单独成门禁。
  'typecheck:tests': {
    label: '类型检查 test/ 守卫（stream-kernel 依赖方向 / 跨端转录 parity）',
    cmd: 'npm',
    args: ['run', 'typecheck:tests'],
  },
  lint: {
    label: 'oxlint 最小规则集（棘轮）',
    cmd: process.execPath,
    args: ['scripts/lint-guard.mjs'],
  },
  'lint:selftest': {
    label: 'lint 门禁自检',
    cmd: process.execPath,
    args: ['scripts/lint-guard.mjs', '--selftest'],
  },
  artifacts: {
    label: '仓库卫生（一次性散落物棘轮）',
    cmd: process.execPath,
    args: ['scripts/verify-tracked-artifacts.mjs'],
  },
  'artifacts:selftest': {
    label: '仓库卫生门禁自检',
    cmd: process.execPath,
    args: ['scripts/verify-tracked-artifacts.mjs', '--selftest'],
  },
  'harness:e2e': {
    label: 'Dev Harness 活体 Electron E2E（单 worker）',
    cmd: 'npm',
    args: ['run', 'test:e2e'],
    shardOnlyIndex: 1,
    isolatedDevHome: true,
    runAfterIfPresent: ['test', 'perf:budget'],
  },
  'harness:selftest': {
    label: 'Dev Harness 隔离/分析/产物门禁自检',
    cmd: 'npm',
    args: ['run', 'dev:test:selftest'],
  },
  'notes:selftest': {
    label: '决策记录门禁自检',
    cmd: process.execPath,
    args: ['scripts/notes-guard.mjs', '--selftest'],
  },
  'doc-budget': {
    label: '全仓文档体量与按周分片/避坑库结构守卫（契约 815）',
    cmd: process.execPath,
    args: ['scripts/doc-budget-guard.mjs'],
  },
  'doc-budget:selftest': {
    label: '全仓文档体量守卫自检（D1–D5 正反例 + 真实接线）',
    cmd: process.execPath,
    args: ['scripts/doc-budget-guard.mjs', '--selftest'],
  },
  'hooks:selftest': {
    label: '条件 hook 守卫自检（return 之后 / 条件块 / 短路与三元表达式）',
    cmd: process.execPath,
    args: ['scripts/hooks-guard.mjs', '--selftest'],
  },
  'engine-fixture-privacy:guard': {
    label: '夹具隐私红线（test/snapshots 不得含家目录路径/凭证/Bearer/PEM/邮箱/公网 IP；零基线）',
    cmd: process.execPath,
    args: ['scripts/engine-fixture-privacy-guard.mjs'],
  },
  'engine-fixture-privacy:selftest': {
    label: '夹具隐私门禁自检（六类红线各自命中 / 掩码不回显原文 / 只收固定文件名）',
    cmd: process.execPath,
    args: ['scripts/engine-fixture-privacy-guard.mjs', '--selftest'],
  },
  'repo-pii:guard': {
    label: '全仓个人信息红线（家目录路径/dash slug/个人邮箱/公网端点/凭证/手机号/本地黑名单；基线只减不增）',
    cmd: process.execPath,
    args: ['scripts/repo-pii-guard.mjs'],
  },
  'repo-pii:selftest': {
    label: '全仓与本地隐私门禁自检（内置规则 / 本地黑名单零回显 / 暂存与提交区间扫描 / 基线棘轮）',
    cmd: process.execPath,
    args: ['scripts/repo-pii-guard.mjs', '--selftest'],
  },
  'engine-fixture:guard': {
    label: 'G3 引擎夹具门禁（改适配器必须同批带夹具/测试；基线之后的提交才强制）',
    cmd: process.execPath,
    args: ['scripts/engine-fixture-guard.mjs'],
  },
  'engine-fixture:selftest': {
    label: 'G3 引擎夹具门禁自检（裸改红 / 夹具绿 / 测试绿 / 豁免绿 / 共享件不报 / 基线棘轮）',
    cmd: process.execPath,
    args: ['scripts/engine-fixture-guard.mjs', '--selftest'],
  },
  'engine-lifecycle:guard': {
    label: 'G6 生命周期内核旁路棘轮（适配器不得裸发 tool.upsert / 直发终态；基线只减不增）',
    cmd: process.execPath,
    args: ['scripts/engine-lifecycle-bypass-guard.mjs'],
  },
  'engine-contract-binding:guard': {
    label:
      'G7 引擎契约必须挂 G1 不变量 / G2 场景（散文契约没有真值绑定即红；存量按基线冻结、只减不增）',
    cmd: process.execPath,
    args: ['scripts/engine-contract-binding-guard.mjs'],
  },
  'engine-contract-binding:selftest': {
    label:
      'G7 契约绑定守卫自检（解析 / 三种绑定证据 / 纯散文红 / 基线冻结 / 收紧提示 / 场景名词边界）',
    cmd: process.execPath,
    args: ['scripts/engine-contract-binding-guard.mjs', '--selftest'],
  },
  'engine-lifecycle:selftest': {
    label: 'G6 生命周期旁路守卫自检（裸事件 / 直接终态 / 三元 / as const / && / 属性访问 / registry 绿 / 基线棘轮与等量替换 / 空扫描拒绝）',
    cmd: process.execPath,
    args: ['scripts/engine-lifecycle-bypass-guard.mjs', '--selftest'],
  },
  'reuse:selftest': {
    label: '跨端复用门禁自检（R1-R7）',
    cmd: process.execPath,
    args: ['scripts/check-reuse.mjs', '--selftest'],
  },
  'interaction-state:selftest': {
    label: '用户交互状态存储 key 棘轮自检（新增散键 / 过期基线 / 受管注册 / 接线）',
    cmd: process.execPath,
    args: ['scripts/interaction-state-guard.mjs', '--selftest'],
  },
  'split-i18n:selftest': {
    label: 'i18n 重拆脚本 fail-closed 自检（共享展开 / 裸 spread / 主入口安全）',
    cmd: process.execPath,
    args: ['scripts/split-i18n.mjs', '--selftest'],
  },
  'ui:selftest': {
    label: '界面约定静态守卫自检（U1 原生 title / U2 原生控件 / U3 原生弹窗 / U4 下伸部裁剪）',
    cmd: process.execPath,
    args: ['scripts/ui-guard.mjs', '--selftest'],
  },
  'agents-md:selftest': {
    label: '契约索引门禁自检（编号重复 / 悬空引用 / 索引漂移 / 基线保真）',
    cmd: process.execPath,
    args: ['scripts/agents-md.mjs', 'check', '--selftest'],
  },
  'arch-budget:selftest': {
    label: '架构体量棘轮自检（分支/语句/字节预算 · 历史账本只减不增 · 路径归一 · 空扫描拒绝）',
    cmd: process.execPath,
    args: ['scripts/arch-budget-guard.mjs', '--selftest'],
  },
  'arch-hub:selftest': {
    label: '架构枢纽、核心 Store 与性能策略真源自检（H1–H6）',
    cmd: process.execPath,
    args: ['scripts/arch-hub-guard.mjs', '--selftest'],
  },
  'baseline-ratchet:selftest': {
    label: '全仓基线/白名单注册、结构与防膨胀判据自检',
    cmd: process.execPath,
    args: ['scripts/baseline-ratchet-guard.mjs', '--selftest'],
  },
  'airspace:selftest': {
    label: 'airspace 静态守卫自检（fixed inset-0 / body portal / 棘轮 / allowlist / 空扫描面）',
    cmd: process.execPath,
    args: ['scripts/airspace-guard.mjs', '--selftest'],
  },
  'airspace:allowlist': {
    label: 'airspace allowlist 失效检查（声明规则一条都没命中即红）',
    cmd: process.execPath,
    args: ['scripts/airspace-guard.mjs', '--check-allowlist'],
  },
  'popup-airspace:selftest': {
    label: 'popup airspace 隔离静态守卫自检（P1–P4 正反例）',
    cmd: process.execPath,
    args: ['scripts/popup-airspace-guard.mjs', '--selftest'],
  },
  'z-layer': {
    label: '桌面/弹出窗/移动端统一 Z-Index 与浮层层级静态守卫（Z1–Z5）',
    cmd: process.execPath,
    args: ['scripts/z-layer-guard.mjs'],
  },
  'z-layer:selftest': {
    label: '统一 Z-Index 静态守卫自检（Z1–Z5 正反例）',
    cmd: process.execPath,
    args: ['scripts/z-layer-guard.mjs', '--selftest'],
  },
  'deps:selftest': {
    label: '依赖方向门禁自检（D1–D15 正反例 + 棘轮三态）',
    cmd: process.execPath,
    args: ['scripts/check-deps.mjs', '--selftest'],
  },
  'engine-literals:selftest': {
    label: '引擎字面量比较棘轮自检（判据正反例 + EngineId 解析 fail-closed）',
    cmd: process.execPath,
    args: ['scripts/check-engine-literals.mjs', '--selftest'],
  },
  'engine-compatibility-guard': {
    label: '引擎兼容性私有旁路守卫（真实扫描 conformance + 全量 engine 单测 + 全仓 replay 三面基线）',
    cmd: process.execPath,
    args: ['scripts/engine-compatibility-guard.mjs'],
  },
  'engine-compatibility:selftest': {
    label: '引擎兼容性私有旁路守卫自检（AST 规则 / 三面基线 / 零旁路 / 增量与负例运行时反例）',
    cmd: process.execPath,
    args: ['scripts/engine-compatibility-guard.mjs', '--selftest'],
  },
  // conformance fixture 的帧形状来自各适配器单测；源用例删/改名后 fixture 会「腐烂
  // 假绿」。本门禁只读核对来源仍活，不跑测试、不联网。
  'conformance-provenance': {
    label: 'conformance fixture 来源保鲜（记录读回：来源用例/条目/fixture label 消失即红）',
    cmd: process.execPath,
    args: ['scripts/conformance-provenance.mjs'],
  },
  'conformance-provenance:selftest': {
    label: 'conformance fixture 来源保鲜自检（来源不存在/标题漂移/条目减少/fixture label 缺失必须红）',
    cmd: process.execPath,
    args: ['scripts/conformance-provenance.mjs', '--selftest'],
  },
  // 面覆盖真实性（P0-4 假绿）：负锚点 / skip 标题不得冒充 positive 覆盖。
  // 独立解析器只读 conformance + anchors，跨文件计数且固定 7 面地板。
  'engine-coverage-truth': {
    label: 'conformance 面覆盖真实性（跨文件 positive；负锚点/skip 不计入；7 面地板）',
    cmd: process.execPath,
    args: ['scripts/engine-coverage-truth.mjs'],
  },
  // 引擎×场景覆盖总表：表必须与磁盘一致，且**漂移必须为 0**（drift 是「同引擎多版本
  // 夹具」的陈旧信号；有漂移就要么重录、要么登记解释，不允许悄悄涨回来）。
  'engine-scenario-coverage:check': {
    label: '引擎×场景覆盖总表新鲜度 + 零漂移（--check --fail-on-drift）',
    cmd: process.execPath,
    args: ['scripts/engine-scenario-coverage.mjs', '--check', '--fail-on-drift'],
  },
  'engine-scenario-coverage:selftest': {
    label: '覆盖总表自检（状态判定 / 过期检测 / n/a 优先次序）',
    cmd: process.execPath,
    args: ['scripts/engine-scenario-coverage.mjs', '--selftest'],
  },
  'engine-coverage-truth:selftest': {
    label: '面覆盖真实性自检（负锚点/skip/knownGaps/存量缺口/跨文件/面地板/变量名 红绿反例）',
    cmd: process.execPath,
    args: ['scripts/engine-coverage-truth.mjs', '--selftest'],
  },
  // engine-doctor 的录制需要真实 CLI/密钥，CI 不能真跑；但它的参数解析、报告渲染与
  // 场景清单可以合成自检 —— 不接进来时「doctor 写坏了」没有任何门禁在守。
  'engine-doctor:selftest': {
    label: '引擎候选版本体检自检（参数 / 报告渲染 / 场景清单）',
    cmd: process.execPath,
    args: ['scripts/engine-doctor.mjs', '--selftest'],
  },
  'pricing-check:selftest': {
    label: '国内官网费率巡检自检（离线，不联网不写报告）',
    cmd: process.execPath,
    args: ['scripts/pricing-check.mjs', '--selftest'],
  },
  'engine-wire-recorder:selftest': {
    label: '引擎 wire 录制器自检（仅合成帧，不触发真实 CLI）',
    cmd: process.execPath,
    args: ['scripts/engine-wire-recorder.mjs', '--selftest'],
  },
  // 差异判据是升级门禁的承重层：method 去标签 / 数组顺序 / 疑似搬家抵扣任何一个
  // 回归都会让 BLOCKING 变 CLEAN。合成反例自检不需要真实夹具。
  'engine-wire-diff:selftest': {
    label: '引擎 wire 差异判据自检（数组顺序/重复/删除、method 标签、疑似搬家、INCONCLUSIVE）',
    cmd: process.execPath,
    args: ['scripts/engine-wire-diff.mjs', '--selftest'],
  },
  'engine-protocol-diff:selftest': {
    label: '引擎协议结构 diff 自检（9 引擎全覆盖 + schema/causality 反例）',
    cmd: process.execPath,
    args: ['scripts/engine-protocol-diff.mjs', '--selftest'],
  },
  'engine-capability-evidence:guard': {
    label: '引擎能力证据对账门禁（子作用域 wire × expected.json 五态审计）',
    cmd: process.execPath,
    args: ['scripts/engine-capability-evidence.mjs', '--check'],
  },
  'engine-capability-evidence:selftest': {
    label: '引擎能力证据对账门禁自检（contradiction / regression / sideChannelError / scope 正/反例自检）',
    cmd: process.execPath,
    args: ['scripts/engine-capability-evidence.mjs', '--selftest'],
  },
  'engine-onboarding:guard': {
    label: '接新引擎注册面棘轮（Record<EngineId> 文件只减不增）',
    cmd: process.execPath,
    args: ['scripts/engine-onboard-inventory.mjs'],
  },
  'engine-onboarding:selftest': {
    label: '接新引擎注册面盘点自检（Pattern / 基线三态）',
    cmd: process.execPath,
    args: ['scripts/engine-onboard-inventory.mjs', '--selftest'],
  },
  'contract-verify:selftest': {
    label: '契约绑定门禁自检（生产点名不算 / manifest 腐烂 / 棘轮）',
    cmd: process.execPath,
    args: ['scripts/contract-verify.mjs', '--selftest'],
  },
  // 暂存区干净检出 typecheck 本身是重门禁（导出 index + 三套 tsc），不进 ci-static 真跑
  //（CI 本就是干净检出）；只把它的自检接进来，证明「漏暂存依赖→红」判据没瞎。
  'staged-typecheck:selftest': {
    label: '暂存区干净检出 typecheck 自检（漏暂存依赖→红 / 补齐→绿）',
    cmd: process.execPath,
    args: ['scripts/staged-typecheck.mjs', '--selftest'],
  },
  'scope:selftest': {
    label: '改动面声明门禁自检（会话隔离 / 匹配器 / 基线过滤）',
    cmd: process.execPath,
    args: ['scripts/scope-guard.mjs', '--selftest'],
  },
  'test-policy': {
    label: '测试执行分级策略（契约 417）',
    cmd: process.execPath,
    args: ['scripts/test-policy-guard.mjs'],
  },
  'test-policy:selftest': {
    label: '测试执行分级策略自检（契约 417）',
    cmd: process.execPath,
    args: ['scripts/test-policy-guard.mjs', '--selftest'],
  },
  'xagent-boundary': {
    label: 'XAgent 跨引擎边界守卫（SessionManager 零入侵 / 核心隔离 / 日志收敛 / 组合根唯一）',
    cmd: process.execPath,
    args: ['scripts/xagent-boundary-guard.mjs'],
  },
  'xagent-boundary:selftest': {
    label: 'XAgent 边界守卫自检（反例拦截 + 正例放行）',
    cmd: process.execPath,
    args: ['scripts/xagent-boundary-guard.mjs', '--selftest'],
  },
  'shell-spawn': {
    label: '契约 408 外部 CLI shell 启动守卫（S1 零容忍 / S2 兜底棘轮）',
    cmd: process.execPath,
    args: ['scripts/shell-spawn-guard.mjs'],
  },
  'shell-spawn:selftest': {
    label: '契约 408 shell 启动守卫自检（反例 / 正例 / 双处接线）',
    cmd: process.execPath,
    args: ['scripts/shell-spawn-guard.mjs', '--selftest'],
  },
  // 跨平台定向测试（Windows/Linux 同 SHA）：清单唯一真源在 scripts/test-platform.mjs，
  // 本门禁只负责编排（契约 344）。CI 的 platform job 在两个 OS 上调用同一聚合；
  // CI 的全量 lane 只在 windows-latest 跑，故本门禁不是「Linux 全量」的替代品。
  platform: {
    label: '跨平台定向测试（Windows/Linux 平台叶子与消费者回归）',
    cmd: process.execPath,
    args: ['scripts/test-platform.mjs'],
  },
  // stream-kernel 新增守卫（P2-1）：内核依赖方向 + 跨端转录语义 parity 是两条
  // **定向**单测，默认 `vitest run` 之外的入口不会触发。不接进静态 lane 的话，
  // 内核长出宿主依赖 / 两端语义分叉都会静默通过评审。
  'stream-kernel:guard': {
    label: 'stream-kernel 守卫（内核依赖方向 + 跨端转录语义 parity）',
    cmd: 'npm',
    args: ['run', 'test:stream-kernel'],
  },
  // pre-commit 钩子正文守卫：`.git/hooks` 不进版本库，钩子正文的唯一真源是
  // scripts/install-hooks.mjs 的 HOOK_BODY。不守它的话，往钩子里塞 typecheck /
  // 全量测试只是一次「字符串编辑」，评审里看不出来，开发者随后就会永久 --no-verify。
  'precommit:guard': {
    label: 'pre-commit 钩子正文与执行体守卫（staged 隐私门禁 + staged lint，禁用重门禁）',
    cmd: process.execPath,
    args: ['scripts/precommit-guard.mjs'],
  },
  'precommit:selftest': {
    label: 'pre-commit 钩子正文守卫自检（9 个变异体：塞重门禁 / 摘隐私门禁 / 去 --staged / 去 exec / 去 MARKER）',
    cmd: process.execPath,
    args: ['scripts/precommit-guard.mjs', '--selftest'],
  },
  // 调度器自身的自检也必须是门禁：否则「门禁编排写错」这件事没有任何门禁在守
  // （孤儿 selftest 的根因就是「自检写了但没人跑」）。
  'gates:selftest': {
    label: '门禁调度器自检（DAG 语义 / CI 口径 / selftest 可达性）',
    cmd: process.execPath,
    args: ['scripts/run-gates.mjs', '--selftest'],
  },
  // 跨端 RPC/事件 wire parity（契约 205/344）：手机调用面 ⊆ 桌面方法面、事件面、
  // TIMEOUT_OVERRIDES 键、基线地板。纯静态 AST 读取，不启动 Electron/relay。
  // 硬门禁不带 --warn（typecheck:web 与 ci-static 同口径硬阻断）。
  'rpc-parity': {
    label: '跨端 RPC/事件 wire parity（方法面 / 事件面 / 超时键 / 基线棘轮）',
    cmd: process.execPath,
    args: ['scripts/rpc-wire-parity-guard.mjs'],
  },
  'rpc-parity:selftest': {
    label: '跨端 RPC/事件 wire parity 自检（28 组夹具 + typecheck/ci-static 接线不变量）',
    cmd: process.execPath,
    args: ['scripts/rpc-wire-parity-guard.mjs', '--selftest'],
  },
  // Electron IPC 面单一真源（契约 205/344）：shared IPC 常量 ↔ preload 暴露面 ↔ main
  // handler/sender 注册面的包含关系。纯静态 AST，只扫 git 已跟踪文件（共享脏树里
  // 他人未跟踪草稿不参与，契约 359）。硬门禁不带 --warn（typecheck:web 与 ci-static 同口径硬阻断）。
  'ipc-parity': {
    label: 'Electron IPC 面单一真源（invoke⊆handler / send⊆on / on⊆sender / channel 唯一 / 地板）',
    cmd: process.execPath,
    args: ['scripts/ipc-surface-parity-guard.mjs'],
  },
  'ipc-parity:selftest': {
    label: 'Electron IPC 面单一真源自检（含别名/包装器 + typecheck/ci-static 接线不变量）',
    cmd: process.execPath,
    args: ['scripts/ipc-surface-parity-guard.mjs', '--selftest'],
  },
  // 引擎逐面 parity 矩阵 + denylist（契约 200）历史上只随全量测试跑，矩阵/denylist
  // 漂移要等发布前才发现（spec §3.5 W5）。给它独立入口并接进 ci-static；判据本身仍
  // 只有 test/engineParity.test.ts 一份（调度器只编排不判据，契约 344）。
  'engine-parity:guard': {
    label: '引擎逐面 parity 矩阵 + denylist（契约 200）',
    cmd: 'npm',
    args: ['run', 'test:engine-parity'],
  },
  test: {
    label: '全量单测',
    cmd: 'npm',
    args: ['test'],
    // 唯一消费 CS_VITEST_SHARD 的门禁：经 CLI `-- --shard=<index>/<count>` 仅作用于当次进程。
    allowShard: true,
  },
  'test:coverage': {
    label: '全量单测（含覆盖率采集）',
    cmd: 'npm',
    args: ['run', 'test:coverage'],
  },
  'coverage:guard': {
    label: '覆盖率棘轮',
    cmd: process.execPath,
    args: ['scripts/coverage-guard.mjs'],
    needs: ['test:coverage'],
  },
  'coverage:selftest': {
    label: '覆盖率门禁自检',
    cmd: process.execPath,
    args: ['scripts/coverage-guard.mjs', '--selftest'],
  },
  // 手机端卡片几何像素实测（契约 381）。**为什么必须是一条门禁**：jsdom 无排版引擎
  // （getBoundingClientRect 恒为零），「⤢ 是否与标题行同轴 / 是否侵入次行 / 标题是否与热区
  // 齐平」只能在 Electron 离屏里量 —— 契约里写死的那些像素口径，靠人工跑探针是守不住的。
  // `--revert` 即它的 `--selftest`：在活 DOM 上复刻修复前标记，证明每条判据真的能红（契约 203）。
  // 单次运行覆盖两态（交付态 26 项 + 复刻态 12 项），故只声明这一条、不另立 selftest 门禁。
  // allowFailure：离屏实测比纯静态门禁重（重建 Tailwind CSS + esbuild bundle + 起离屏窗口），
  // 先按灰度观察若干轮 CI，确认在 CI 宿主上稳定后再摘掉这个开关转硬门禁（契约 205 纪律 4）。
  'wfcard:probe': {
    label: '手机端卡片几何像素实测（契约 381 · 交付态 + 复刻态能红自检）',
    cmd: process.execPath,
    args: ['node_modules/electron/cli.js', 'scripts/_wfcard-row-probe.cjs', '--revert'],
    allowFailure: true,
  },
  // 桌面 PoC-A/B 离屏几何 Lint（公理 D3/D4/A3/A4/A6 · 0.5px DOM 盒容差 + 6 类活 DOM 变异反例自检）。
  // 先按 allowFailure 灰度观察 CI 稳定性（与 wfcard:probe 同口径），连续绿灯后再转硬阻断。
  'layout:lint': {
    label: '离屏几何 Lint（PoC-A/B · 0.5px 盒容差 + 6 类变异反例自检）',
    cmd: process.execPath,
    args: ['node_modules/electron/cli.js', 'scripts/layout-lint.cjs', '--selftest'],
    allowFailure: true,
  },
  'layout:scan:selftest': {
    label: '活体 CDP 几何扫描器自检（参数/注入脚本/公理分组）',
    cmd: process.execPath,
    args: ['scripts/layout-scan-live.mjs', '--selftest'],
  },
  // P0 止血闸与度量自检（合入闸 / 钩子 / 诊断周报）
  'land:selftest': {
    label: 'P0 合入闸自检（land.mjs：主树拒 / 接缝包 / trailers / 拆分提交 / 隔离报告）',
    cmd: process.execPath,
    args: ['scripts/land.mjs', '--selftest'],
  },
  'pre-commit:selftest': {
    label: '本地 pre-commit 钩子自检（暂存区隐私/本地黑名单/夹具/身份 + staged lint）',
    cmd: process.execPath,
    args: ['scripts/git-hooks/pre-commit.mjs', '--selftest'],
  },
  'commit-msg:selftest': {
    label: 'P0 提交规范与隐私红线钩子自检（commit-msg.mjs：隐私禁旁路 / fix trailers / Behavior-Change / P2 flip）',
    cmd: process.execPath,
    args: ['scripts/git-hooks/commit-msg.mjs', '--selftest'],
  },
  'pre-push:selftest': {
    label: '本地 pre-push 最终隐私防火墙自检（待推送区间全提交身份/信息/路径/对象与本地黑名单拦截）',
    cmd: process.execPath,
    args: ['scripts/git-hooks/pre-push.mjs', '--selftest'],
  },
  'install-hooks:selftest': {
    label: 'P0 git 钩子安装器与三层隐私钩子/旧分支 worktree 兜底自检（install-hooks.mjs）',
    cmd: process.execPath,
    args: ['scripts/install-hooks.mjs', '--selftest'],
  },
  'health-report:selftest': {
    label: 'P0 工程诊断周报自检（health-report.mjs）',
    cmd: process.execPath,
    args: ['scripts/health-report.mjs', '--selftest'],
  },
  'seam:validate': {
    label: '接缝路径表物理存在性校验（seam-packs）',
    cmd: process.execPath,
    args: ['scripts/run-seam-tests.mjs', '--validate-only'],
  },
  'seam:selftest': {
    label: '接缝感知门禁自检（run-seam-tests.mjs）',
    cmd: process.execPath,
    args: ['scripts/run-seam-tests.mjs', '--selftest'],
  },
  'usage-timing': {
    label: 'G2 用量生成时长同槽与显式未计时棘轮（usage-timing-guard.mjs）',
    cmd: process.execPath,
    args: ['scripts/usage-timing-guard.mjs'],
  },
  'usage-timing:selftest': {
    label: 'G2 用量生成时长守卫自检（usage-timing-guard.mjs）',
    cmd: process.execPath,
    args: ['scripts/usage-timing-guard.mjs', '--selftest'],
  },
  'session-setting-write': {
    label: '设置切换单写出口与零引擎分支守卫（session-setting-write-guard.mjs）',
    cmd: process.execPath,
    args: ['scripts/session-setting-write-guard.mjs'],
  },
  'session-setting-write:selftest': {
    label: '设置切换单写出口守卫自检（session-setting-write-guard.mjs）',
    cmd: process.execPath,
    args: ['scripts/session-setting-write-guard.mjs', '--selftest'],
  },
  'perf-hygiene': {
    label: 'P1–P7 全仓性能卫生 AST 棘轮（真实扫描）',
    cmd: process.execPath,
    args: ['scripts/perf-hygiene-guard.mjs'],
  },
  'perf-hygiene:selftest': {
    label: 'P1–P7 性能卫生、双态豁免与基线膨胀阻断自检',
    cmd: process.execPath,
    args: ['scripts/perf-hygiene-guard.mjs', '--selftest'],
  },
  'perf-diagnostics:selftest': {
    label: '三流六板块、事故时间线、三平台 live 与真实日志夹具自检',
    cmd: process.execPath,
    args: ['.agents/skills/perf-diagnostics/scan.mjs', '--selftest'],
  },
  'perf:budget': {
    label: '硬件无关复杂度、字节与 V8 堆预算回归',
    cmd: process.execPath,
    args: [
      'node_modules/vitest/vitest.mjs',
      'run',
      'test/perf/helpers.test.ts',
      'test/perf/perfBudget.test.ts',
      'test/perf/perfArchitectureInvariants.test.ts',
      'test/perf/envelope.test.ts',
    ],
    // 行为 lane 分片执行时只在主分片（1/N）跑一次，并在同批含 test 时排在 test 之后，
    // 避免 4 分片重复跑 4 遍及与全核 Vitest 争抢 4 核 runner 内存/CPU。
    shardOnlyIndex: 1,
    runAfterIfPresent: ['test'],
  },
  'release-notes:check': {
    label: '双语 Release Notes 出版规范与双处接线守卫（契约 841）',
    cmd: process.execPath,
    args: ['scripts/release-notes.mjs', '--check'],
  },
  'release-notes:selftest': {
    label: 'Release Notes 格式化与双语出版规范门禁自检（契约 841）',
    cmd: process.execPath,
    args: ['scripts/release-notes.mjs', '--selftest'],
  },
};

/** 命名聚合：本地与 CI 共用同一份声明。 */
const AGGREGATES = {
  'ci-static': [
    'gates:selftest',
    'typecheck',
    'typecheck:web',
    'typecheck:mobile',
    'typecheck:tests',
    'lint',
    'lint:selftest',
    'engine-fixture:guard',
    'engine-fixture:selftest',
    'engine-fixture-privacy:guard',
    'engine-fixture-privacy:selftest',
    'repo-pii:guard',
    'repo-pii:selftest',
    'engine-lifecycle:guard',
    'engine-lifecycle:selftest',
    'engine-contract-binding:guard',
    'engine-contract-binding:selftest',
    'artifacts',
    'artifacts:selftest',
    'harness:selftest',
    'notes:selftest',
    'doc-budget',
    'doc-budget:selftest',
    'hooks:selftest',
    'reuse:selftest',
    'interaction-state:selftest',
    'split-i18n:selftest',
    'ui:selftest',
    'pricing-check:selftest',
    'deps:selftest',
    'engine-literals:selftest',
    // 真实扫描与 selftest 必须成对：只有 selftest 时，判据写坏了或存量破窗都无人发现。
    'engine-compatibility-guard',
    'engine-compatibility:selftest',
    'conformance-provenance',
    'conformance-provenance:selftest',
    'engine-coverage-truth',
    'engine-coverage-truth:selftest',
    // 引擎×场景覆盖总表：表与磁盘一致 + 零漂移（有漂移必须重录或登记解释）。
    'engine-scenario-coverage:check',
    'engine-scenario-coverage:selftest',
    'engine-doctor:selftest',
    'engine-wire-recorder:selftest',
    'engine-wire-diff:selftest',
    'engine-protocol-diff:selftest',
    'engine-capability-evidence:guard',
    'engine-capability-evidence:selftest',
    'engine-onboarding:guard',
    'engine-onboarding:selftest',
    'contract-verify:selftest',
    'staged-typecheck:selftest',
    'arch-budget:selftest',
    'arch-hub:selftest',
    'baseline-ratchet:selftest',
    'agents-md:selftest',
    'airspace:selftest',
    'airspace:allowlist',
    'popup-airspace:selftest',
    'z-layer',
    'z-layer:selftest',
    'scope:selftest',
    'test-policy',
    'test-policy:selftest',
    'xagent-boundary',
    'xagent-boundary:selftest',
    'shell-spawn',
    'shell-spawn:selftest',
    'stream-kernel:guard',
    'precommit:guard',
    'precommit:selftest',
    'rpc-parity',
    'rpc-parity:selftest',
    'ipc-parity',
    'ipc-parity:selftest',
    // 契约 200：矩阵/denylist 漂移在静态 lane 就红，不再等到发布前的全量测试。
    'engine-parity:guard',
    'wfcard:probe',
    'layout:lint',
    'layout:scan:selftest',
    // P0 止血闸与度量自检
    'land:selftest',
    'pre-commit:selftest',
    'commit-msg:selftest',
    'pre-push:selftest',
    'install-hooks:selftest',
    'health-report:selftest',
    'seam:validate',
    'seam:selftest',
    'usage-timing',
    'usage-timing:selftest',
    'session-setting-write',
    'session-setting-write:selftest',
    'perf-hygiene',
    'perf-hygiene:selftest',
    'perf-diagnostics:selftest',
    'release-notes:check',
    'release-notes:selftest',
  ],
  'ci-behavior': ['test', 'perf:budget', 'harness:e2e'],
  'ci-coverage': ['test:coverage', 'coverage:guard', 'coverage:selftest'],
  // 跨平台定向：CI 的 platform job 在 windows-latest / ubuntu-latest 两个 runner 上
  // 调用本聚合（同一份清单、同一 SHA）。单独命名而不并进 ci-static，是因为它必须
  // 在**两个 OS** 上各跑一遍，不能只在静态 lane 的 Windows runner 上跑一次。
  platform: ['platform'],
  // 单跑一条（spec §3.3 W3.7 的验收命令）：`node scripts/run-gates.mjs deps:selftest`。
  // 与 wfcard-probe / rpc-parity 同形（单门禁聚合），门禁声明仍只有 GATES 一份（契约 344）。
  'deps:selftest': ['deps:selftest'],
  'perf:budget': ['perf:budget'],
  // 单跑一条：`node scripts/run-gates.mjs wfcard-probe`（改手机端卡片几何时按需跑，不必等 ci-static 全量）。
  'wfcard-probe': ['wfcard:probe'],
  // 单跑一条：`node scripts/run-gates.mjs layout-lint`（改桌面顶栏/弹窗/活动流几何时按需跑）。
  'layout-lint': ['layout:lint', 'layout:scan:selftest'],
  // 单跑一条（spec §3.1 W1.6 的验收命令）：`node scripts/run-gates.mjs rpc-parity`
  // / `node scripts/run-gates.mjs rpc-parity:selftest`。沿用 wfcard-probe 的「单门禁聚合」
  // 形态，门禁声明仍只有 GATES 一份（契约 344）。
  'rpc-parity': ['rpc-parity'],
  'rpc-parity:selftest': ['rpc-parity:selftest'],
  // 单跑一条：`node scripts/run-gates.mjs ipc-parity` / `ipc-parity:selftest`。
  'ipc-parity': ['ipc-parity'],
  'ipc-parity:selftest': ['ipc-parity:selftest'],
  // 单跑一条（spec §3.5 W5.2 的验收命令）：`node scripts/run-gates.mjs engine-parity:guard`。
  // 与 deps:selftest / rpc-parity 同形（单门禁聚合），门禁声明仍只有 GATES 一份（契约 344）。
  'engine-parity:guard': ['engine-parity:guard'],
  'engine-compatibility-guard': ['engine-compatibility-guard'],
  'engine-compatibility:selftest': ['engine-compatibility:selftest'],
  'conformance-provenance': ['conformance-provenance'],
  'conformance-provenance:selftest': ['conformance-provenance:selftest'],
  'engine-coverage-truth': ['engine-coverage-truth'],
  'engine-coverage-truth:selftest': ['engine-coverage-truth:selftest'],
  'engine-doctor:selftest': ['engine-doctor:selftest'],
  'engine-wire-recorder:selftest': ['engine-wire-recorder:selftest'],
  'engine-wire-diff:selftest': ['engine-wire-diff:selftest'],
  'engine-protocol-diff:selftest': ['engine-protocol-diff:selftest'],
  'engine-upgrade': [
    'engine-fixture-privacy:guard',
    'engine-fixture:guard',
    'engine-lifecycle:guard',
    'engine-contract-binding:guard',
    'engine-compatibility-guard',
    'conformance-provenance',
    'engine-coverage-truth',
    'engine-scenario-coverage:check',
    'engine-parity:guard',
    'engine-doctor:selftest',
    'engine-wire-recorder:selftest',
    'engine-wire-diff:selftest',
    'engine-protocol-diff:selftest',
    'engine-capability-evidence:guard',
    'engine-capability-evidence:selftest',
  ],
  'engine-onboarding:guard': ['engine-onboarding:guard'],
  'engine-onboarding:selftest': ['engine-onboarding:selftest'],
  'pricing-check:selftest': ['pricing-check:selftest'],
};
// ci-all = CI 全部 lane 的并集（含跨平台定向）。本地 `npm run check:ci` 因此也会跑
// 当前 OS 的 platform 套件；跨 OS 的证明仍由 CI 的两个 runner 各跑一次兑现。
AGGREGATES['ci-all'] = [
  ...AGGREGATES['ci-static'],
  ...AGGREGATES['ci-behavior'],
  ...AGGREGATES['ci-coverage'],
  ...AGGREGATES['platform'],
];

// ------------------------------------------------------------------ DAG

/**
 * 纯函数：把聚合展开成待跑门禁集合，并校验依赖闭包完整。
 *
 * 依赖若不在集合内则**报错而不是忽略** —— 静默忽略等于「依赖写了但没生效」，
 * 那正是调度器要消灭的那类漂移。
 */
function planGates(aggregateNames, gateTable = GATES, aggregates = AGGREGATES) {
  const selected = new Set();
  for (const name of aggregateNames) {
    const list = aggregates[name];
    if (!list) throw new Error(`未知聚合：${name}（可用：${Object.keys(aggregates).join(', ')}）`);
    for (const g of list) selected.add(g);
  }
  for (const g of selected) {
    if (!gateTable[g]) throw new Error(`聚合引用了未定义的门禁：${g}`);
  }
  for (const g of selected) {
    for (const dep of [...(gateTable[g].needs ?? []), ...(gateTable[g].after ?? [])]) {
      if (!selected.has(dep)) {
        throw new Error(`门禁 ${g} 依赖 ${dep}，但 ${dep} 不在本次聚合内（依赖写了却没生效）`);
      }
    }
  }
  return [...selected];
}

/**
 * 纯函数：拓扑分层 —— 返回按「可并发批次」分组的门禁。
 *
 * 分层而不是线性排序：同一层内没有依赖关系，可以并发跑（这正是调度器相对 `&&` 的价值）。
 *
 * `needs` 与 `after` 都影响**排序**，区别在失败传播（见 runAggregates）：
 *   needs —— 硬依赖，前驱失败则本门禁跳过
 *   after —— 软顺序，只要求排在其后，前驱失败也照跑
 * 有环时报错而不是死循环。
 */
function topoLayers(names, gateTable = GATES) {
  const remaining = new Set(names);
  const done = new Set();
  const layers = [];
  const preds = (g) => [...(gateTable[g].needs ?? []), ...(gateTable[g].after ?? [])];
  while (remaining.size) {
    const ready = [...remaining].filter((g) => preds(g).every((d) => done.has(d) || !remaining.has(d)));
    if (!ready.length) {
      throw new Error(`门禁依赖成环，无法排序：${[...remaining].join(', ')}`);
    }
    // 同层内保持声明顺序，让日志与 CI 面板稳定可比。
    ready.sort((a, b) => names.indexOf(a) - names.indexOf(b));
    layers.push(ready);
    for (const g of ready) {
      remaining.delete(g);
      done.add(g);
    }
  }
  return layers;
}

/**
 * 纯函数：把在当前执行集合内的 `runAfterIfPresent` 合并进 `after`，供 runAggregates / cmdList / selftest 共享。
 */
function buildEffectiveOrderTable(names, gateTable = GATES) {
  const activeSet = new Set(names);
  const orderTable = { ...gateTable };
  for (const g of names) {
    const extraAfter = (gateTable[g]?.runAfterIfPresent ?? []).filter((d) => activeSet.has(d));
    if (extraAfter.length) {
      orderTable[g] = {
        ...gateTable[g],
        after: [...new Set([...(gateTable[g].after ?? []), ...extraAfter])],
      };
    }
  }
  return orderTable;
}

// ------------------------------------------------------------------ 执行

/** 在环境变量对象中大小写不敏感地读取键值（优先精确匹配，忽略 undefined 值，兼容 Windows 混合大小写环境块）。 */
function readEnvCaseInsensitive(env, name) {
  if (!env) return undefined;
  if (Object.prototype.hasOwnProperty.call(env, name) && env[name] !== undefined) {
    return env[name];
  }
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && k.toLowerCase() === target) return v;
  }
  return undefined;
}

/** 大小写不敏感地删除环境变量键（防 Windows CreateProcess 同名异大小写双键冲突）。 */
function deleteEnvCaseInsensitive(target, key) {
  const lower = key.toLowerCase();
  for (const existing of Object.keys(target)) {
    if (existing.toLowerCase() === lower) delete target[existing];
  }
}

/** 大小写不敏感地设置或删除环境变量（undefined/null 表示删除键而非留空串）。 */
function setOrDeleteEnv(target, key, value) {
  deleteEnvCaseInsensitive(target, key);
  if (value !== undefined && value !== null) {
    target[key] = String(value);
  }
}

/**
 * 解析并强校验 CS_VITEST_SHARD（`<index>/<count>`，1 <= index <= count 且为安全整数）。
 * 空值返回 null；非法格式或越界立即抛 RangeError（fail-closed）。
 */
function parseVitestShard(raw) {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const match = /^(\d+)\/(\d+)$/u.exec(trimmed);
  if (match) {
    const index = Number(match[1]);
    const count = Number(match[2]);
    if (Number.isSafeInteger(index) && Number.isSafeInteger(count) && count >= 1 && index >= 1 && index <= count) {
      return { index, count, spec: `${index}/${count}` };
    }
  }
  throw new RangeError(`CS_VITEST_SHARD 无效：${trimmed}（应为 <index>/<count>，且 1 <= index <= count）`);
}

/**
 * 解析单条门禁的执行环境变量：
 *   - 支持 gate.env 大小写不敏感地覆盖或删除键（undefined/null 即删键）；
 *   - 支持 engine 注入 CS_TARGET_ENGINE；
 *   - 最终始终大小写不敏感地剥离 CS_VITEST_SHARD（分片只经 GATES.test CLI 参数传递，永不泄漏给子进程）。
 */
function resolveGateEnv(gate, { baseEnv = process.env, engine } = {}) {
  const out = { ...baseEnv };
  if (gate?.env) {
    for (const [k, v] of Object.entries(gate.env)) {
      setOrDeleteEnv(out, k, v);
    }
  }
  if (engine) {
    setOrDeleteEnv(out, 'CS_TARGET_ENGINE', engine);
  }
  deleteEnvCaseInsensitive(out, 'CS_VITEST_SHARD');
  return out;
}

/** 解析单条门禁的实际启动参数（cmd / args / env）：仅 allowShard 门禁追加 --shard CLI 参数。 */
function resolveGateInvocation(gate, { baseEnv = process.env, engine, shard = null } = {}) {
  const env = resolveGateEnv(gate, { baseEnv, engine });
  if (gate.isolatedDevHome) {
    env.CS_DEV_HOME = join(
      os.tmpdir(),
      `cs-harness-gate-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    );
  }
  const args = [...(gate.args ?? [])];
  if (shard && gate.allowShard) {
    if (gate.cmd === 'npm') args.push('--', `--shard=${shard.spec}`);
    else args.push(`--shard=${shard.spec}`);
  }
  return { cmd: gate.cmd, args, env };
}

/** 跑一条门禁；返回 {ok, code, ms}。 */
function runGate(name, gate, { engine, shard = null, baseEnv = process.env } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const { cmd, args, env } = resolveGateInvocation(gate, { baseEnv, engine, shard });
    const child = spawn(cmd, args, {
      cwd: ROOT,
      env,
      stdio: 'inherit',
      shell: false,
      // Windows 上 npm 是 .cmd，spawn 不带 shell 找不到 —— 显式走 npm.cmd。
      ...(process.platform === 'win32' && cmd === 'npm' ? { shell: true } : {}),
    });
    const cleanupIsolatedDevHome = () => {
      if (!gate.isolatedDevHome || !env.CS_DEV_HOME) return;
      if (!path.resolve(env.CS_DEV_HOME).startsWith(path.resolve(os.tmpdir()))) return;
      try {
        rmSync(env.CS_DEV_HOME, { recursive: true, force: true });
      } catch {
        /* cleanup is best-effort; next run uses a fresh path */
      }
    };
    child.on('error', (err) => {
      console.error(`[gates] ${name} 无法启动：${err.message}`);
      cleanupIsolatedDevHome();
      resolve({ ok: false, code: -1, ms: Date.now() - started });
    });
    child.on('close', (code) => {
      cleanupIsolatedDevHome();
      resolve({ ok: code === 0, code, ms: Date.now() - started });
    });
  });
}

async function runAggregates(
  aggregateNames,
  {
    failFast = true,
    concurrency,
    engine,
    changedFiles,
    tiers,
    env = process.env,
    gateTable = GATES,
    aggregates = AGGREGATES,
    runner = runGate,
    log = console.log,
  } = {},
) {
  let effectiveGateTable = gateTable;
  let effectiveAggregates = aggregates;
  let effectiveEngine = engine;
  if (aggregateNames.includes('engine-upgrade')) {
    const resolvedTiers = tiers ?? readEngineTiers(ROOT);
    const resolvedChanged = changedFiles ?? detectGitChangedFiles(ROOT);
    const scope = classifyEngineUpgradeScope({
      engine,
      changedFiles: resolvedChanged,
      tiers: resolvedTiers,
    });
    const baseUpgradeList = aggregates['engine-upgrade'] ?? [];
    const afterGate = baseUpgradeList.includes('engine-compatibility-guard')
      ? 'engine-compatibility-guard'
      : undefined;
    const { extraGates, extraGateNames } = buildEngineUpgradeGates({
      scope,
      tiers: resolvedTiers,
      afterGate,
    });
    effectiveGateTable = { ...gateTable, ...extraGates };
    effectiveAggregates = {
      ...aggregates,
      'engine-upgrade': [...baseUpgradeList, ...extraGateNames],
    };
    if (scope.mode === 'single-engine') {
      effectiveEngine = scope.engines[0];
    }
    log(
      `[gates] engine-upgrade 分流：mode=${scope.mode}${
        scope.mode === 'single-engine'
          ? ` (${effectiveEngine}, T${scope.tier})`
          : ` (${scope.engines.length} 引擎全量)`
      }；依据=${scope.reason}`,
    );
    if (scope.mode === 'single-engine' && scope.sharedCoreTouched) {
      log(
        `[gates] ⚠ 检测到共享核改动（${scope.sharedCoreHits.slice(0, 3).join(', ')}${
          scope.sharedCoreHits.length > 3 ? ' 等' : ''
        }），合流前请跑不带 --engine 的全量 engine-upgrade`,
      );
    }
  }
  const plannedNames = planGates(aggregateNames, effectiveGateTable, effectiveAggregates);
  // 无论本次聚合是否含分片门禁，先强校验 CS_VITEST_SHARD（畸形值全局 fail-closed），
  // 仅当集合包含 allowShard 门禁时才激活分片（单跑 perf:budget 等合法环境值自动忽略）。
  const parsedShard = parseVitestShard(readEnvCaseInsensitive(env, 'CS_VITEST_SHARD'));
  const hasShardableGate = plannedNames.some((g) => Boolean(effectiveGateTable[g]?.allowShard));
  const activeShard = hasShardableGate ? parsedShard : null;
  const names = [];
  for (const g of plannedNames) {
    const onlyIdx = effectiveGateTable[g]?.shardOnlyIndex;
    if (activeShard && onlyIdx !== undefined && activeShard.index !== onlyIdx) {
      log(`[gates] 非主分片 ${activeShard.spec} 略过 ${g}（仅在主分片 ${onlyIdx}/${activeShard.count} 执行）`);
      continue;
    }
    names.push(g);
  }
  const orderTable = buildEffectiveOrderTable(names, effectiveGateTable);
  const layers = topoLayers(names, orderTable);
  const limit = Math.max(1, concurrency ?? Math.min(4, os.cpus().length || 1));
  // ci-all 是本地「一次跑齐」聚合：关闭 failFast 以兑现 AGENTS.md 的一次跑齐
  // （HEAD 的 failFast=true 会在静态失败后跳过后续层；这是有意的行为变更）。
  // 代价：静态失败后仍会跑 test 与 test:coverage 两次全量。CI 三条 lane 各自聚合不受影响。
  const effectiveFailFast = failFast && !aggregateNames.includes('ci-all');

  log(
    `[gates] 聚合：${aggregateNames.join(', ')}${effectiveEngine ? `（目标引擎 ${effectiveEngine}）` : ''}${activeShard ? `（分片 ${activeShard.spec}）` : ''}（${names.length} 条门禁，${layers.length} 层，并发 ${limit}）`,
  );
  for (const [i, layer] of layers.entries()) {
    log(`[gates] 第 ${i + 1} 层：${layer.join(', ')}`);
  }

  const results = new Map();
  const skipped = new Set();
  let aborted = false;

  for (const layer of layers) {
    // 层内按并发度切批（层内无依赖，可任意顺序）。
    for (let i = 0; i < layer.length; i += limit) {
      // 同层前批已失败：本批及后续批属「未启动」，必须计入 skipped 后终止本层。
      if (aborted && effectiveFailFast) {
        for (const g of layer.slice(i)) skipped.add(g);
        break;
      }
      const batch = layer.slice(i, i + limit);
      const runnable = [];
      for (const g of batch) {
        // 只有 needs（硬依赖）未成功才跳过；after（软顺序）失败不影响本门禁。
        // 「未成功」= 已失败且非 allowFailure，或依赖本身被 skipped（传递性）。
        const missing = (effectiveGateTable[g].needs ?? []).filter((d) => {
          // 依赖被 skipped（含 allowFailure 自身被跳过）→ 传递跳过；已运行的
          // allowFailure 失败不阻塞下游。
          if (skipped.has(d)) return true;
          if (effectiveGateTable[d].allowFailure) return false;
          const r = results.get(d);
          return r ? !r.ok : false;
        });
        if (missing.length) {
          skipped.add(g);
          log(`[gates] 跳过 ${g}（依赖未成功或被跳过：${missing.join(', ')}）`);
        } else {
          runnable.push(g);
        }
      }
      const settled = await Promise.all(
        runnable.map(async (g) => {
          const gateDef = effectiveGateTable[g];
          const shardForGate = activeShard && gateDef.allowShard ? activeShard : null;
          log(`\n[gates] ▶ ${g}${shardForGate ? ` [shard ${shardForGate.spec}]` : ''} — ${gateDef.label}`);
          const r = await runner(g, gateDef, { engine: effectiveEngine, shard: shardForGate, baseEnv: env });
          results.set(g, r);
          const soft = !r.ok && effectiveGateTable[g].allowFailure;
          log(
            `[gates] ${r.ok ? '✓' : soft ? '⚠' : '✗'} ${g}` +
              `（${(r.ms / 1000).toFixed(1)}s，exit ${r.code}${soft ? '，允许失败' : ''}）`,
          );
          // GitHub Actions 里 job 原始日志需登录才能读，只有注解可匿名取；把失败门禁名
          // 直接抬成注解，避免「只知道 static 红了、不知道红在哪条门禁」。
          if (!r.ok && !soft && process.env.GITHUB_ACTIONS === 'true') {
            log(`::error::[gates] ✗ ${g}（exit ${r.code}，${(r.ms / 1000).toFixed(1)}s）`);
          }
          return r;
        }),
      );
      // allowFailure 的门禁不算「失败」，不触发 fail-fast。
      if (
        effectiveFailFast &&
        settled.some((r, idx) => !r.ok && !effectiveGateTable[runnable[idx]].allowFailure)
      ) {
        aborted = true;
      }
    }
    if (aborted && effectiveFailFast) {
      for (const later of layers.slice(layers.indexOf(layer) + 1).flat()) skipped.add(later);
      break;
    }
  }

  // 汇总
  log('\n[gates] ===== 汇总 =====');
  let failed = 0;
  let softFailed = 0;
  for (const g of names) {
    const r = results.get(g);
    if (!r) {
      if (skipped.has(g)) log(`  ⊘ ${g}  跳过`);
      continue;
    }
    const soft = !r.ok && effectiveGateTable[g].allowFailure;
    if (!r.ok) {
      if (soft) softFailed += 1;
      else failed += 1;
    }
    log(`  ${r.ok ? '✓' : soft ? '⚠' : '✗'} ${g}  ${(r.ms / 1000).toFixed(1)}s`);
  }
  const ran = results.size;
  log(
    `[gates] 跑了 ${ran}/${names.length} 条，失败 ${failed} 条` +
      `${softFailed ? `，允许失败 ${softFailed} 条` : ''}，跳过 ${skipped.size} 条。`,
  );
  return failed === 0 && skipped.size === 0;
}

// ------------------------------------------------------------------ 模式

function cmdList() {
  console.log('[gates] 聚合：');
  for (const [name, gates] of Object.entries(AGGREGATES)) {
    console.log(`\n  ${name}（${gates.length}）`);
    for (const g of gates) {
      const gateDef = GATES[g];
      const tags = [];
      if (gateDef.needs?.length) tags.push(`needs: ${gateDef.needs.join(', ')}`);
      if (gateDef.after?.length) tags.push(`after: ${gateDef.after.join(', ')}`);
      if (gateDef.runAfterIfPresent?.length) tags.push(`afterIfPresent: ${gateDef.runAfterIfPresent.join(', ')}`);
      if (gateDef.shardOnlyIndex !== undefined) tags.push(`shardOnly: ${gateDef.shardOnlyIndex}`);
      if (gateDef.allowShard) tags.push('allowShard');
      console.log(`    ${g}${tags.length ? `  ← ${tags.join(' | ')}` : ''}`);
    }
  }
  console.log('\n[gates] 门禁依赖图（拓扑分层）：');
  for (const name of Object.keys(AGGREGATES)) {
    const planned = planGates([name]);
    const layers = topoLayers(planned, buildEffectiveOrderTable(planned));
    console.log(`  ${name}: ${layers.map((l, i) => `L${i + 1}[${l.join(' ')}]`).join(' → ')}`);
  }
}

// -------------------------------------------------- selftest 可达性（派生式）

/**
 * 从 package.json 的 `typecheck:web` 链上取出被 node 直接启动的守卫脚本。
 *
 * 为什么派生而不是维护一张名单：名单必然漂移 —— 新增一个守卫却忘了给它接
 * selftest 门禁，正是本判据要拦的「孤儿自检」（ui-guard / agents-md 就这样长期
 * 只有真实门禁、没有自检门禁）。链路是 npm script，只有 `&&` 串联（`;` / `|`
 * 会吞退出码，本仓不允许），逐段取 `node <script>.mjs` 即可。
 */
function typecheckWebGuardScripts() {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const cmd = pkg?.scripts?.['typecheck:web'];
  if (typeof cmd !== 'string') throw new Error('package.json 缺少 scripts["typecheck:web"]');
  const scripts = [];
  for (const segment of cmd.split('&&')) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    if (tokens.length < 2) continue;
    if (tokens[0] !== 'node' && !/\/node$/u.test(tokens[0])) continue;
    const script = tokens[1];
    if (!script.endsWith('.mjs')) continue;
    if (!scripts.includes(script)) scripts.push(script);
  }
  return scripts;
}

/** 守卫是否支持 --selftest（读源码判定，不维护能力名单）；脚本不存在返回 null。 */
function guardSelftestCapability(script) {
  const abs = join(ROOT, script);
  if (!existsSync(abs)) return null;
  return readFileSync(abs, 'utf8').includes('--selftest');
}

/** 某守卫对应的 selftest 门禁名（args 同时含该脚本与 --selftest）；无则 null。 */
function selftestGateFor(gateTable, script) {
  for (const [name, gate] of Object.entries(gateTable)) {
    const args = gate.args ?? [];
    if (args.includes(script) && args.includes('--selftest')) return name;
  }
  return null;
}

/**
 * 纯函数：给定门禁表与聚合列表，返回「有 --selftest 能力却没接 selftest 门禁」的守卫。
 *
 * 反例自检直接复用本函数（把聚合列表摘掉一条再求值），所以它必须对真实声明返回空、
 * 对摘除后的声明报出该守卫 —— 判据与声明同源，不会退化成恒真/恒假的摆设（契约 205）。
 */
function missingSelftestWiring(gateTable, aggregateList, guardScripts) {
  return guardScripts.filter((script) => {
    const gate = selftestGateFor(gateTable, script);
    return !gate || !aggregateList.includes(gate);
  });
}

/** 合成反例自检：证明 DAG 语义（分层、硬依赖、成环、闭包校验）真的生效。 */
async function cmdSelftest() {
  const problems = [];
  const T = {
    a: { cmd: 'x', args: [] },
    b: { cmd: 'x', args: [], needs: ['a'] },
    c: { cmd: 'x', args: [], needs: ['a'] },
    d: { cmd: 'x', args: [], needs: ['b', 'c'] },
  };

  // 1) 拓扑分层：a 单独一层；b、c 同层（可并发）；d 最后。
  const layers = topoLayers(['a', 'b', 'c', 'd'], T);
  if (layers.length !== 3) problems.push(`[selftest] 分层数应为 3，得到 ${layers.length}`);
  if (layers[0]?.join() !== 'a') problems.push(`[selftest] 第一层应为 a，得到 ${layers[0]}`);
  if (layers[1]?.join() !== 'b,c') problems.push(`[selftest] 第二层应为 b,c（可并发），得到 ${layers[1]}`);
  if (layers[2]?.join() !== 'd') problems.push(`[selftest] 第三层应为 d，得到 ${layers[2]}`);

  // 2) 成环必须报错（而不是静默死循环或漏跑）。
  const cyclic = {
    x: { cmd: 'x', args: [], needs: ['y'] },
    y: { cmd: 'x', args: [], needs: ['x'] },
  };
  let threw = false;
  try {
    topoLayers(['x', 'y'], cyclic);
  } catch {
    threw = true;
  }
  if (!threw) problems.push('[selftest] 依赖成环未被检出');

  // 3) 闭包校验：依赖不在集合内必须报错（防「依赖写了却没生效」）。
  let unknownAggThrew = false;
  try {
    planGates(['__nonexistent__'], T);
  } catch {
    unknownAggThrew = true;
  }
  if (!unknownAggThrew) problems.push('[selftest] 未知聚合未被检出');

  // 3b) 真正的依赖闭包：b needs a，但 a 不在本次聚合内 → 必须报错。
  const closureTable = { a: { cmd: 'x', args: [] }, b: { cmd: 'x', args: [], needs: ['a'] } };
  let closureThrew = false;
  try {
    planGates(['agg'], closureTable, { agg: ['b'] });
  } catch (err) {
    closureThrew = true;
    if (!String(err.message).includes('依赖 a')) problems.push(`[selftest] 闭包错误信息未点名 a：${err.message}`);
  }
  if (!closureThrew) problems.push('[selftest] 依赖闭包未被检出（b needs a 但 a 不在聚合内）');

  // 3c) planGates 的「可用聚合」必须来自传入表，而不是全局 AGGREGATES。
  try {
    planGates(['nope'], T, { customAgg: [] });
  } catch (err) {
    if (!String(err.message).includes('customAgg') || String(err.message).includes('ci-static')) {
      problems.push(`[selftest] planGates 错误信息未使用注入聚合表：${err.message}`);
    }
  }

  // 4) 真实聚合必须能展开且依赖闭包完整（含 runAfterIfPresent 合并后的有效分层，防止拼写/成环）。
  for (const name of Object.keys(AGGREGATES)) {
    try {
      const planned = planGates([name]);
      topoLayers(planned, buildEffectiveOrderTable(planned));
      if (!planned.length) problems.push(`[selftest] 聚合 ${name} 展开为空`);
    } catch (err) {
      problems.push(`[selftest] 聚合 ${name} 无法展开：${err.message}`);
    }
  }

  // 5) after（软顺序）参与排序但不参与失败传播；needs 参与失败传播。
  const softTable = {
    a: { cmd: 'x', args: [] },
    b: { cmd: 'x', args: [], after: ['a'] },
  };
  const softLayers = topoLayers(['a', 'b'], softTable);
  if (softLayers.length !== 2 || softLayers[0].join() !== 'a') {
    problems.push(`[selftest] after 未参与排序：${JSON.stringify(softLayers)}`);
  }

  // 6) 每个被引用的门禁都必须有可执行的 cmd/args（防声明了却跑不起来）。
  for (const [name, gate] of Object.entries(GATES)) {
    if (!gate.cmd || !Array.isArray(gate.args)) problems.push(`[selftest] 门禁 ${name} 缺少 cmd/args`);
    if (!gate.label) problems.push(`[selftest] 门禁 ${name} 缺少 label`);
  }

  // 6b) 孤儿硬门禁：GATES 声明了但没有任何聚合引用 = 永远不会跑（BP-PROC-001 同类）。
  //     反例自检证明判据不是恒真摆设：合成一个孤儿门禁必须被检出。
  {
    const detectOrphans = (gates, aggs) => {
      const refs = new Set(
        Object.entries(aggs)
          .filter(([name]) => name.startsWith('ci-'))
          .flatMap(([, list]) => list),
      );
      return Object.keys(gates).filter((name) => !refs.has(name));
    };
    const orphans = detectOrphans(GATES, AGGREGATES);
    if (orphans.length) problems.push(`[selftest] 以下门禁未被任何 ci-* lane 引用（孤儿门禁）：${orphans.join(', ')}`);
    if (detectOrphans({ orphan: {} }, { 'foo': ['foo'] }).length !== 1) {
      problems.push('[selftest] 孤儿门禁反例未被检出（单门禁聚合不应算 ci 引用）');
    }
    if (detectOrphans({ orphan: {} }, { 'ci-static': ['orphan'] }).length !== 0) {
      problems.push('[selftest] 孤儿门禁正例误报（ci-static 引用应算已接线）');
    }
  }

  // 7) 声明字段类型与不变量守卫：allowFailure/allowShard 必须为布尔；shardOnlyIndex 必须为正安全整数；
  //    runAfterIfPresent 必须全部指向 GATES 已定义门禁；任何门禁的 needs 不得指向带 shardOnlyIndex 的门禁
  //    （次分片会略过 shardOnlyIndex 门禁，若存在下游 needs 会绕过硬依赖）。
  for (const [name, gate] of Object.entries(GATES)) {
    if (gate.allowFailure !== undefined && typeof gate.allowFailure !== 'boolean') {
      problems.push(`[selftest] 门禁 ${name} 的 allowFailure 不是布尔值`);
    }
    if (gate.allowShard !== undefined && typeof gate.allowShard !== 'boolean') {
      problems.push(`[selftest] 门禁 ${name} 的 allowShard 不是布尔值`);
    }
    if (gate.isolatedDevHome !== undefined && typeof gate.isolatedDevHome !== 'boolean') {
      problems.push(`[selftest] 门禁 ${name} 的 isolatedDevHome 不是布尔值`);
    }
    if (
      gate.shardOnlyIndex !== undefined &&
      (typeof gate.shardOnlyIndex !== 'number' || !Number.isSafeInteger(gate.shardOnlyIndex) || gate.shardOnlyIndex < 1)
    ) {
      problems.push(`[selftest] 门禁 ${name} 的 shardOnlyIndex 必须为正安全整数`);
    }
    if (gate.runAfterIfPresent !== undefined) {
      if (!Array.isArray(gate.runAfterIfPresent)) {
        problems.push(`[selftest] 门禁 ${name} 的 runAfterIfPresent 必须是数组`);
      } else {
        for (const dep of gate.runAfterIfPresent) {
          if (typeof dep !== 'string' || !GATES[dep]) {
            problems.push(`[selftest] 门禁 ${name} 的 runAfterIfPresent 引用了不存在的门禁：${String(dep)}`);
          }
        }
      }
    }
    for (const dep of gate.needs ?? []) {
      if (GATES[dep]?.shardOnlyIndex !== undefined) {
        problems.push(`[selftest] 门禁 ${name} 的硬依赖 needs 指向了仅主分片门禁 ${dep}`);
      }
    }
  }
  const harnessGate = GATES['harness:e2e'];
  if (!harnessGate?.isolatedDevHome) {
    problems.push('[selftest] harness:e2e 必须注入独立 CS_DEV_HOME');
  } else {
    const harnessInvocation = resolveGateInvocation(harnessGate, { baseEnv: { PATH: process.env.PATH } });
    if (!harnessInvocation.env.CS_DEV_HOME || !path.isAbsolute(harnessInvocation.env.CS_DEV_HOME)) {
      problems.push('[selftest] harness:e2e 未产生绝对路径 CS_DEV_HOME');
    }
    const harnessInvocationWithInherited = resolveGateInvocation(harnessGate, {
      baseEnv: { PATH: process.env.PATH, CS_DEV_HOME: '/tmp/shared-harness-home' },
    });
    if (
      harnessInvocationWithInherited.env.CS_DEV_HOME === '/tmp/shared-harness-home' ||
      harnessInvocationWithInherited.env.CS_DEV_HOME === harnessInvocation.env.CS_DEV_HOME
    ) {
      problems.push('[selftest] harness:e2e 必须覆盖继承的 CS_DEV_HOME 并分配唯一临时目录');
    }
    if (!harnessGate.runAfterIfPresent?.includes('perf:budget')) {
      problems.push('[selftest] harness:e2e 必须排在 perf:budget 之后');
    }
  }

  // 8) ★ 口径一致性：CI 各 lane 调用的聚合，其并集必须恰好等于 ci-all。
  //    这是「本地 npm run check:ci 与 CI 完全一致」的机器化判据 —— 只靠人工核对
  //    必然漂移（新增一条 lane 却忘了加进 ci-all，本地就漏跑一道门禁）。
  try {
    const ciYml = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')
      .split('\n')
      .filter((line) => !line.trim().startsWith('#'))
      .join('\n');
    // 两种调用形态都要认：三条 Windows lane 走 `npm run check:ci:*`，platform 走
    // `node scripts/run-gates.mjs platform`（矩阵 job 直接调聚合）。只认前者会让
    // 新增 lane 静默漏出并集 —— 正是本判据要防的口径漂移。
    // static lane 用 `run: |` 包了 tee + 失败注解，命令不再紧跟 `run:`；故改为提取 **run 正文**
    // （单行 `run:` + `run: |` 缩进块，剥掉行尾注释）再按命令起始边界匹配。
    // 不能退化成全文匹配：`- name: Run npm run check:ci:static` 配 `run: echo skip`、
    // `run: echo ok # npm run check:ci:static`、`Write-Host "skip npm run check:ci:static"`
    // 都会让漏跑门禁的 lane 蒙混过关。
    const stripYamlComment = (s) => {
      const idx = s.search(/\s#/u);
      return idx < 0 ? s : s.slice(0, idx);
    };
    const extractRunBodies = (yml) => {
      const lines = yml.split('\n');
      const out = [];
      for (let i = 0; i < lines.length; i += 1) {
        const m = /^(\s*)(?:-\s+)?run:\s*(.*)$/u.exec(lines[i]);
        if (!m) continue;
        const indent = m[1].length;
        const inline = m[2];
        if (inline && !/^[|>]/u.test(inline)) {
          out.push(stripYamlComment(inline));
          continue;
        }
        for (let j = i + 1; j < lines.length; j += 1) {
          const line = lines[j];
          if (!line.trim()) continue;
          if (line.length - line.trimStart().length <= indent) break;
          out.push(stripYamlComment(line.trim()));
        }
      }
      return out.join('\n');
    };
    // 命令起始边界：行首 / `;` / `&` / `|` / `(` / `$(` 之后才算真的调用
    const LANE_CALL_RE =
      /(?:^|[;&|(]\s*|\$\(\s*)(?:npm run check:ci:([a-z-]+)|node scripts\/run-gates\.mjs ([a-z-]+))/gmu;
    const laneCallsOf = (yml) =>
      [...extractRunBodies(yml).matchAll(LANE_CALL_RE)].map((m) => (m[1] ? `ci-${m[1]}` : m[2]));
    const invoked = laneCallsOf(ciYml);
    const uniq = [...new Set(invoked)].sort();
    const expected = ['ci-behavior', 'ci-coverage', 'ci-static', 'platform'];
    if (JSON.stringify(uniq) !== JSON.stringify(expected)) {
      problems.push(
        `[selftest] CI lane 聚合与预期不符：CI 调用 [${uniq.join(', ')}]，预期 [${expected.join(', ')}]`,
      );
    }
    // 反例自检（可失败性）：步骤名 / 行尾注释 / 被 echo 的字符串里出现 lane 命令，都不算
    // 「CI 真的调了这条 lane」——放宽成全文匹配时这三种形态会让漏跑的 lane 静默放行。
    const mentionOnly = [
      'jobs:',
      '  static:',
      '    steps:',
      '      - name: Run npm run check:ci:static',
      '        run: echo skip',
      '      - name: Trailing comment',
      '        run: echo ok # npm run check:ci:behavior',
      '      - name: Echoed string',
      '        run: |',
      '          Write-Host "skip npm run check:ci:coverage"',
    ].join('\n');
    const mentionCalls = laneCallsOf(mentionOnly);
    if (mentionCalls.length !== 0) {
      problems.push(
        `[selftest] 反例未被检出：步骤名/注释/echo 里的 lane 命令不得算调用，实际识别出 ${mentionCalls.join(', ')}`,
      );
    }
    // 正例自检：`run: |` 块正文里的真调用必须被识别（否则 static lane 会被判成漏调）。
    const blockCall = [
      '      - name: Static gates (ci-static)',
      '        run: |',
      '          $log = Join-Path $env:RUNNER_TEMP "ci-static.log"',
      '          npm run check:ci:static -- --no-fail-fast 2>&1 | Tee-Object -FilePath $log',
    ].join('\n');
    const blockCalls = laneCallsOf(blockCall);
    if (blockCalls.join() !== 'ci-static') {
      problems.push(
        `[selftest] 正例未被检出：run: | 块正文里的 check:ci:static 应被识别，实际 ${blockCalls.join(', ') || '未识别'}`,
      );
    }
    // CI 的 platform 矩阵必须同时包含两个 runner：少一个 OS，platform 门禁就退化成
    // 单 OS 自证（跨平台结论不再成立），而 job 名 / 调用命令看起来仍然正确。
    //
    // **必须限定在 platform job 块内取 matrix**：从整个 ci.yml 找第一个 `matrix:` / `os:`
    // 会随 job 增删读错对象（将来别的 job 先出现矩阵，判据就会静默校验错 job）。
    const jobBlockOf = (yml, job) => {
      const lines = yml.split('\n');
      const start = lines.findIndex((line) => new RegExp(`^  ${job}:\\s*$`, 'u').test(line));
      if (start < 0) return '';
      let end = lines.length;
      for (let i = start + 1; i < lines.length; i += 1) {
        if (/^  [A-Za-z0-9_-]+:\s*$/u.test(lines[i]) || /^\S/u.test(lines[i])) {
          end = i;
          break;
        }
      }
      return lines.slice(start, end).join('\n');
    };
    // static job 必须携带 --no-fail-fast（一次 CI 暴露全部独立静态问题，避免一红遮百丑）。
    const STATIC_NO_FAIL_FAST_RE =
      /(?:^|[;&|(]\s*|\$\(\s*)(?:npm run check:ci:static\s+--\s+(?:[^|;&\n]*\s)?--no-fail-fast|node scripts\/run-gates\.mjs\s+(?:[^|;&\n]*\s)?ci-static\s+(?:[^|;&\n]*\s)?--no-fail-fast|node scripts\/run-gates\.mjs\s+--no-fail-fast\s+(?:[^|;&\n]*\s)?ci-static)(?=\s|$|[;&|<>])/mu;
    const validateStaticNoFailFast = (yml) => {
      const staticBlock = jobBlockOf(yml, 'static');
      if (!staticBlock) return 'CI 缺少 static job 块';
      const body = extractRunBodies(staticBlock);
      if (!STATIC_NO_FAIL_FAST_RE.test(body)) {
        return 'CI static job 调用 ci-static 时未携带 --no-fail-fast';
      }
      return '';
    };
    const staticNoFailFastErr = validateStaticNoFailFast(ciYml);
    if (staticNoFailFastErr) problems.push(`[selftest] ${staticNoFailFastErr}`);
    for (const [label, sample] of [
      [
        'static 漏传 --no-fail-fast',
        'jobs:\n  static:\n    steps:\n      - name: Run\n        run: npm run check:ci:static\n',
      ],
      [
        'static 步骤名冒充 --no-fail-fast',
        'jobs:\n  static:\n    steps:\n      - name: Static --no-fail-fast\n        run: npm run check:ci:static\n',
      ],
      [
        'static 行尾注释冒充 --no-fail-fast',
        'jobs:\n  static:\n    steps:\n      - name: Run\n        run: npm run check:ci:static # --no-fail-fast\n',
      ],
      [
        'static 后续命令携带 --no-fail-fast',
        'jobs:\n  static:\n    steps:\n      - name: Run\n        run: npm run check:ci:static && echo --no-fail-fast\n',
      ],
    ]) {
      if (!validateStaticNoFailFast(sample)) {
        problems.push(`[selftest] 反例未被检出：${label} 时仍放行`);
      }
    }
    // ci.yml on.push.branches 必须监听 ci/**（支持免 PR 的批次验证推送 git push origin HEAD:ci/<ts>）。
    // 严格先定位顶层 on: 块，再在其内定位 push: 块，防止 jobs.push 等异位键冒充通过。
    const hasCiBranchTrigger = (yml) => {
      const allLines = yml.split('\n');
      const onStart = allLines.findIndex((l) => /^on:\s*$/u.test(l));
      if (onStart < 0) return false;
      let onEnd = allLines.length;
      for (let i = onStart + 1; i < allLines.length; i += 1) {
        if (/^\S/u.test(allLines[i])) {
          onEnd = i;
          break;
        }
      }
      const onLines = allLines.slice(onStart + 1, onEnd);
      const pushRelIdx = onLines.findIndex((l) => /^  push:\s*$/u.test(l));
      if (pushRelIdx < 0) return false;
      let pushEnd = onLines.length;
      for (let i = pushRelIdx + 1; i < onLines.length; i += 1) {
        if (/^  [A-Za-z0-9_-]+:\s*/u.test(onLines[i])) {
          pushEnd = i;
          break;
        }
      }
      const pushBlock = onLines.slice(pushRelIdx + 1, pushEnd).join('\n');
      const flowBranches = /^\s+branches:\s*\[([^\]]*)\]/mu.exec(pushBlock)?.[1] ?? '';
      const items = flowBranches
        .split(',')
        .map((s) => s.trim().replace(/^['"]|['"]$/gu, ''))
        .filter(Boolean);
      if (items.includes('ci/**')) return true;
      const lines = pushBlock.split('\n');
      const idx = lines.findIndex((l) => /^\s+branches:\s*$/u.test(l));
      if (idx < 0) return false;
      const baseIndent = lines[idx].length - lines[idx].trimStart().length;
      for (let i = idx + 1; i < lines.length; i += 1) {
        const line = lines[i];
        if (!line.trim()) continue;
        if (line.length - line.trimStart().length <= baseIndent) break;
        const val = /^\s+-\s+(.*)$/u.exec(line)?.[1]?.trim().replace(/^['"]|['"]$/gu, '');
        if (val === 'ci/**') return true;
      }
      return false;
    };
    if (!hasCiBranchTrigger(ciYml)) {
      problems.push('[selftest] CI on.push.branches 未包含 ci/**（批次验证分支无法自动触发 CI）');
    }
    if (!hasCiBranchTrigger("on:\n  push:\n    branches:\n      - main\n      - 'ci/**'\n")) {
      problems.push('[selftest] 正例未被检出：on.push.branches 使用 YAML block list 时应识别 ci/**');
    }
    for (const [label, sample] of [
      ['仅含 main', 'on:\n  push:\n    branches: [main]\n  pull_request:\n'],
      ['仅有 workflow_dispatch', 'on:\n  workflow_dispatch:\n'],
      ['jobs.push 冒充 on.push', 'on:\n  workflow_dispatch:\njobs:\n  push:\n    branches: [ci/**]\n'],
      ['异位顶层块冒充 on.push', 'meta:\n  push:\n    branches: [ci/**]\non:\n  pull_request:\n'],
    ]) {
      if (hasCiBranchTrigger(sample)) {
        problems.push(`[selftest] 反例未被检出：${label} 时误判已监听 ci/**`);
      }
    }
    const matrixRunnersOf = (block) =>
      (/matrix:\s*[\s\S]*?os:\s*\[([^\]]*)\]/u.exec(block)?.[1] ?? '')
        .split(',')
        .map((os) => os.trim())
        .filter(Boolean);
    const platformJob = jobBlockOf(ciYml, 'platform');
    if (!platformJob) problems.push('[selftest] CI 缺少 platform job 块（platform 矩阵判据无从核对）');
    const matrixOs = matrixRunnersOf(platformJob);
    for (const runner of ['windows-latest', 'ubuntu-latest']) {
      if (!matrixOs.includes(runner)) {
        problems.push(`[selftest] CI platform 矩阵缺 ${runner}（实际：${matrixOs.join(', ') || '未声明 os 列表'}）`);
      }
    }
    // 反例自检（可失败性）：① 只有单 runner 的 platform 块必须判出缺项；② 前面的 job
    // 也有 matrix 时不得读错对象（判据必须落在 platform 块上）。
    const syntheticSingle = [
      'jobs:',
      '  build:',
      '    strategy:',
      '      matrix:',
      '        os: [macos-latest, windows-latest, ubuntu-latest]',
      '  platform:',
      '    strategy:',
      '      matrix:',
      '        os: [windows-latest]',
      '',
    ].join('\n');
    const singleMatrix = matrixRunnersOf(jobBlockOf(syntheticSingle, 'platform'));
    const detectedMissing = ['windows-latest', 'ubuntu-latest'].filter((runner) => !singleMatrix.includes(runner));
    if (detectedMissing.join() !== 'ubuntu-latest') {
      problems.push(`[selftest] 反例未被检出：单 runner 矩阵应判出缺 ubuntu-latest，实际 ${detectedMissing.join() || '未判出缺项'}`);
    }
    if (singleMatrix.includes('macos-latest')) {
      problems.push(`[selftest] 矩阵判据读错了 job：取到 build 的 os 列表（${singleMatrix.join(', ')}）而不是 platform 块`);
    }
    // CI 的 test 分片矩阵必须完整连续（1/N..N/N，无漏片/重片），且 CS_VITEST_SHARD 精确绑定在
    // job 级 env 或执行 check:ci:behavior 的步骤上 + fail-fast: false。
    const extractStepBlocks = (block) => {
      const lines = block.split('\n');
      const stepsIdx = lines.findIndex((line) => /^    steps:\s*$/u.test(line));
      if (stepsIdx < 0) return { jobHeader: block, steps: [] };
      const jobHeader = lines.slice(0, stepsIdx).join('\n');
      const steps = [];
      let current = null;
      for (let i = stepsIdx + 1; i < lines.length; i += 1) {
        if (/^      -\s+/u.test(lines[i])) {
          if (current) steps.push(current.join('\n'));
          current = [lines[i]];
        } else if (current) {
          current.push(lines[i]);
        }
      }
      if (current) steps.push(current.join('\n'));
      return { jobHeader, steps };
    };
    // 按缩进精确提取某一步骤/头部中 `env:` 块内是否存在合法的 CS_VITEST_SHARD: ${{ matrix.shard }}。
    // 严格校验缩进层级与行尾锚点，防止跨键吞入同级 `with:` 或放行尾随垃圾字符。
    const hasShardEnv = (text) => {
      const lines = text.split('\n');
      const shardValRe =
        /^\s+CS_VITEST_SHARD:\s*(?:'\$\{\{\s*matrix\.shard\s*\}\}'|"\$\{\{\s*matrix\.shard\s*\}\}"|\$\{\{\s*matrix\.shard\s*\}\})\s*$/u;
      for (let i = 0; i < lines.length; i += 1) {
        const m = /^(\s+)env:\s*$/u.exec(lines[i]);
        if (!m) continue;
        const envIndent = m[1].length;
        for (let j = i + 1; j < lines.length; j += 1) {
          const line = lines[j];
          if (!line.trim()) continue;
          const indent = line.length - line.trimStart().length;
          if (indent <= envIndent) break;
          if (shardValRe.test(stripYamlComment(line))) return true;
        }
      }
      return false;
    };
    const validateTestShardJob = (block) => {
      const errs = [];
      if (!block) return ['CI 缺少 test job 块'];
      const { jobHeader, steps } = extractStepBlocks(block);
      const shardListRaw = /matrix:\s*[\s\S]*?shard:\s*\[([^\]]*)\]/u.exec(jobHeader)?.[1] ?? '';
      const shards = shardListRaw
        .split(',')
        .map((s) => s.trim().replace(/^['"]|['"]$/gu, ''))
        .filter(Boolean);
      if (shards.length < 2) {
        errs.push(`CI test 矩阵 shard 数量应 >= 2（实际：${shards.join(', ') || '未声明'}）`);
      } else {
        const seen = new Set();
        for (const entry of shards) {
          const m = /^(\d+)\/(\d+)$/u.exec(entry);
          if (!m) {
            errs.push(`CI test shard 格式非法：${entry}`);
            continue;
          }
          const idx = Number(m[1]);
          const total = Number(m[2]);
          if (total !== shards.length || idx < 1 || idx > total) {
            errs.push(`CI test shard 编号与总数不匹配：${entry}（共 ${shards.length} 项）`);
          }
          if (seen.has(idx)) errs.push(`CI test shard 编号重复：${entry}`);
          seen.add(idx);
        }
        for (let i = 1; i <= shards.length; i += 1) {
          if (!seen.has(i)) errs.push(`CI test 缺少分片 ${i}/${shards.length}`);
        }
      }
      const behaviorSteps = steps.filter((step) => laneCallsOf(step).includes('ci-behavior'));
      if (behaviorSteps.length === 0) {
        errs.push('CI test job 未找到调用 ci-behavior 的步骤');
      } else if (!hasShardEnv(jobHeader) && !behaviorSteps.every((step) => hasShardEnv(step))) {
        errs.push('CI test job 未在 job 级 env 或 ci-behavior 执行步骤上绑定 CS_VITEST_SHARD: ${{ matrix.shard }}');
      }
      if (!/^\s+fail-fast:\s*false\s*$/mu.test(jobHeader)) {
        errs.push('CI test 矩阵未在 strategy 中设置 fail-fast: false（单分片失败会取消兄弟分片信号）');
      }
      return errs;
    };
    for (const err of validateTestShardJob(jobBlockOf(ciYml, 'test'))) {
      problems.push(`[selftest] ${err}`);
    }
    // 分片完整性反例自检（漏片 / 重片 / 缺 env / env 错挂步骤 / 跨键 with 注入 / 尾随垃圾 / 步骤名冒充 fail-fast / 单片 / 错总数）。
    const shardNegFixtures = [
      [
        '缺失 4/4 分片',
        [
          'jobs:',
          '  other:',
          '    strategy:',
          '      matrix:',
          "        shard: ['1/2', '2/2']",
          '  test:',
          '    strategy:',
          '      fail-fast: false',
          '      matrix:',
          "        shard: ['1/4', '2/4', '3/4']",
          '    steps:',
          '      - name: Run',
          '        env:',
          '          CS_VITEST_SHARD: ${{ matrix.shard }}',
          '        run: npm run check:ci:behavior',
        ].join('\n'),
      ],
      [
        '重复 2/4 分片',
        [
          'jobs:',
          '  test:',
          '    strategy:',
          '      fail-fast: false',
          '      matrix:',
          "        shard: ['1/4', '2/4', '2/4', '4/4']",
          '    steps:',
          '      - name: Run',
          '        env:',
          '          CS_VITEST_SHARD: ${{ matrix.shard }}',
          '        run: npm run check:ci:behavior',
        ].join('\n'),
      ],
      [
        '漏传 CS_VITEST_SHARD',
        [
          'jobs:',
          '  test:',
          '    strategy:',
          '      fail-fast: false',
          '      matrix:',
          "        shard: ['1/2', '2/2']",
          '    steps:',
          '      - name: Run',
          '        run: npm run check:ci:behavior',
        ].join('\n'),
      ],
      [
        'CS_VITEST_SHARD 错挂在无关步骤',
        [
          'jobs:',
          '  test:',
          '    strategy:',
          '      fail-fast: false',
          '      matrix:',
          "        shard: ['1/2', '2/2']",
          '    steps:',
          '      - name: Checkout',
          '        env:',
          '          CS_VITEST_SHARD: ${{ matrix.shard }}',
          '        run: echo ok',
          '      - name: Run',
          '        run: npm run check:ci:behavior',
        ].join('\n'),
      ],
      [
        'CS_VITEST_SHARD 误落在同级 with 键下',
        [
          'jobs:',
          '  test:',
          '    strategy:',
          '      fail-fast: false',
          '      matrix:',
          "        shard: ['1/2', '2/2']",
          '    steps:',
          '      - name: Run',
          '        env:',
          '          OTHER: 1',
          '        with:',
          '          CS_VITEST_SHARD: ${{ matrix.shard }}',
          '        run: npm run check:ci:behavior',
        ].join('\n'),
      ],
      [
        'CS_VITEST_SHARD 带尾随垃圾字符',
        [
          'jobs:',
          '  test:',
          '    strategy:',
          '      fail-fast: false',
          '      matrix:',
          "        shard: ['1/2', '2/2']",
          '    steps:',
          '      - name: Run',
          '        env:',
          '          CS_VITEST_SHARD: ${{ matrix.shard }}_GARBAGE',
          '        run: npm run check:ci:behavior',
        ].join('\n'),
      ],
      [
        '缺少 fail-fast: false（步骤名冒充）',
        [
          'jobs:',
          '  test:',
          '    strategy:',
          '      matrix:',
          "        shard: ['1/2', '2/2']",
          '    steps:',
          '      - name: fail-fast: false',
          '        env:',
          '          CS_VITEST_SHARD: ${{ matrix.shard }}',
          '        run: npm run check:ci:behavior',
        ].join('\n'),
      ],
      [
        '单分片 1/1',
        [
          'jobs:',
          '  test:',
          '    strategy:',
          '      fail-fast: false',
          '      matrix:',
          "        shard: ['1/1']",
          '    steps:',
          '      - name: Run',
          '        env:',
          '          CS_VITEST_SHARD: ${{ matrix.shard }}',
          '        run: npm run check:ci:behavior',
        ].join('\n'),
      ],
      [
        '分片总数不匹配 1/3,2/3',
        [
          'jobs:',
          '  test:',
          '    strategy:',
          '      fail-fast: false',
          '      matrix:',
          "        shard: ['1/3', '2/3']",
          '    steps:',
          '      - name: Run',
          '        env:',
          '          CS_VITEST_SHARD: ${{ matrix.shard }}',
          '        run: npm run check:ci:behavior',
        ].join('\n'),
      ],
    ];
    for (const [label, sample] of shardNegFixtures) {
      if (validateTestShardJob(jobBlockOf(sample, 'test')).length === 0) {
        problems.push(`[selftest] 反例未被检出：${label} 时 validateTestShardJob 仍放行`);
      }
    }

    // all-checks-passed 聚合判定与 needs 同步守卫（契约 344：新增 lane 未写入 needs/失败 if 或漏 !cancelled() 必须红）。
    const extractYamlFieldValue = (block, key) => {
      const lines = block.split('\n');
      const keyRe = new RegExp(`^(\\s*)(?:-\\s+)?${key}:\\s*(.*)$`, 'u');
      for (let i = 0; i < lines.length; i += 1) {
        const m = keyRe.exec(lines[i]);
        if (!m) continue;
        const baseIndent = m[1].length + (lines[i].trimStart().startsWith('- ') ? 2 : 0);
        const inline = stripYamlComment(m[2]).trim();
        if (inline && !/^[|>]/u.test(inline)) return inline;
        const collected = [];
        for (let j = i + 1; j < lines.length; j += 1) {
          const line = lines[j];
          if (!line.trim()) continue;
          const indent = line.length - line.trimStart().length;
          if (indent <= baseIndent) break;
          collected.push(stripYamlComment(line.trim()));
        }
        return collected.join('\n');
      }
      return '';
    };
    const extractNeedsList = (jobHeader) => {
      const flow = /^\s+needs:\s*\[([^\]]*)\]/mu.exec(jobHeader);
      if (flow) {
        return flow[1]
          .split(',')
          .map((s) => s.trim().replace(/^['"]|['"]$/gu, ''))
          .filter(Boolean);
      }
      const lines = jobHeader.split('\n');
      const idx = lines.findIndex((l) => /^\s+needs:\s*$/u.test(l));
      if (idx < 0) return [];
      const baseIndent = lines[idx].length - lines[idx].trimStart().length;
      const out = [];
      for (let j = idx + 1; j < lines.length; j += 1) {
        const line = lines[j];
        if (!line.trim()) continue;
        if (line.length - line.trimStart().length <= baseIndent) break;
        const item = /^\s+-\s+([A-Za-z0-9_-]+)/u.exec(line);
        if (item) out.push(item[1]);
      }
      return out;
    };
    const extractTopLevelJobs = (yml) => {
      const lines = yml.split('\n');
      const jobsStart = lines.findIndex((l) => /^jobs:\s*$/u.test(l));
      if (jobsStart < 0) return [];
      const out = [];
      for (let i = jobsStart + 1; i < lines.length; i += 1) {
        if (/^\S/u.test(lines[i])) break;
        const m = /^  ([A-Za-z0-9_-]+):\s*$/u.exec(lines[i]);
        if (m) out.push(m[1]);
      }
      return out;
    };
    const validateAllChecksPassed = (yml) => {
      const errs = [];
      const block = jobBlockOf(yml, 'all-checks-passed');
      if (!block) return ['CI 缺少 all-checks-passed job 块'];
      const { jobHeader, steps } = extractStepBlocks(block);
      const jobIf = extractYamlFieldValue(jobHeader, 'if');
      if (!/!cancelled\(\)|always\(\)/u.test(jobIf)) {
        errs.push('CI all-checks-passed 缺少 job 级 if: ${{ !cancelled() }}（上游失败时会被跳过留下假绿）');
      }
      const neededJobs = extractNeedsList(jobHeader);
      if (neededJobs.length === 0) {
        errs.push('CI all-checks-passed 未声明 needs 列表');
        return errs;
      }
      const upstreamJobs = extractTopLevelJobs(yml).filter((j) => j !== 'all-checks-passed');
      for (const upstream of upstreamJobs) {
        if (!neededJobs.includes(upstream)) {
          errs.push(`CI 上游 job ${upstream} 未加入 all-checks-passed 的 needs 列表`);
        }
      }
      const failStep = steps.find((step) => /(?:^|[;&|]\s*)exit\s+1(?:\s|$)/mu.test(extractRunBodies(step)));
      if (!failStep) {
        errs.push('CI all-checks-passed 缺少命令级 exit 1 失败判定步骤');
        return errs;
      }
      const ifExpr = extractYamlFieldValue(failStep, 'if');
      if (!ifExpr) {
        errs.push('CI all-checks-passed 失败判定步骤缺少 if 条件');
        return errs;
      }
      for (const job of neededJobs) {
        if (job === 'coverage') {
          if (
            !/needs\.coverage\.result\s*==\s*'failure'/u.test(ifExpr) ||
            !/needs\.coverage\.result\s*==\s*'cancelled'/u.test(ifExpr)
          ) {
            errs.push('CI all-checks-passed 未拦截 needs.coverage.result 的 failure/cancelled 状态');
          }
          if (
            !/github\.event_name\s*==\s*'schedule'/u.test(ifExpr) ||
            !/github\.event_name\s*==\s*'workflow_dispatch'/u.test(ifExpr) ||
            !/needs\.coverage\.result\s*!=\s*'success'/u.test(ifExpr)
          ) {
            errs.push('CI all-checks-passed 未在 schedule/workflow_dispatch 下强制校验 needs.coverage.result == success');
          }
        } else if (!new RegExp(`\\bneeds\\.${job}\\.result\\s*!=\\s*'success'`, 'u').test(ifExpr)) {
          errs.push(`CI all-checks-passed 的失败判定 if 未检查 needs.${job}.result != 'success'`);
        }
      }
      return errs;
    };
    for (const err of validateAllChecksPassed(ciYml)) {
      problems.push(`[selftest] ${err}`);
    }
    const acpNegFixtures = [
      [
        'needs 含 extra 但 if 未检查',
        [
          'jobs:',
          '  static:',
          '  test:',
          '  coverage:',
          '  platform:',
          '  extra:',
          '  all-checks-passed:',
          '    needs: [static, test, coverage, platform, extra]',
          '    if: ${{ !cancelled() }}',
          '    steps:',
          '      - name: Fail',
          '        if: >-',
          "          needs.static.result != 'success' ||",
          "          needs.test.result != 'success' ||",
          "          needs.platform.result != 'success' ||",
          "          needs.coverage.result == 'failure' ||",
          "          needs.coverage.result == 'cancelled' ||",
          "          ((github.event_name == 'workflow_dispatch' || github.event_name == 'schedule') && needs.coverage.result != 'success')",
          '        run: exit 1',
        ].join('\n'),
      ],
      [
        '新增上游 job 未加入 needs',
        [
          'jobs:',
          '  static:',
          '  extra:',
          '  all-checks-passed:',
          '    needs: [static]',
          '    if: ${{ !cancelled() }}',
          '    steps:',
          '      - name: Fail',
          "        if: needs.static.result != 'success'",
          '        run: exit 1',
        ].join('\n'),
      ],
      [
        'if: false 但在 env 里伪造 needs 条件',
        [
          'jobs:',
          '  static:',
          '  all-checks-passed:',
          '    needs: [static]',
          '    if: ${{ !cancelled() }}',
          '    steps:',
          '      - name: Fail',
          '        if: false',
          '        env:',
          "          SPOOF: needs.static.result != 'success'",
          '        run: exit 1',
        ].join('\n'),
      ],
      [
        '逻辑反向 needs.static.result == success',
        [
          'jobs:',
          '  static:',
          '  all-checks-passed:',
          '    needs: [static]',
          '    if: ${{ !cancelled() }}',
          '    steps:',
          '      - name: Fail',
          "        if: needs.static.result == 'success'",
          '        run: exit 1',
        ].join('\n'),
      ],
      [
        '缺少 job 级 !cancelled()',
        [
          'jobs:',
          '  static:',
          '  all-checks-passed:',
          '    needs: [static]',
          '    steps:',
          '      - name: Fail',
          "        if: needs.static.result != 'success'",
          '        run: exit 1',
        ].join('\n'),
      ],
      [
        'echo exit 1 假失败步骤',
        [
          'jobs:',
          '  static:',
          '  all-checks-passed:',
          '    needs: [static]',
          '    if: ${{ !cancelled() }}',
          '    steps:',
          '      - name: Fail',
          "        if: needs.static.result != 'success'",
          '        run: echo "would exit 1"',
        ].join('\n'),
      ],
      [
        '漏查 schedule/workflow_dispatch 的 coverage',
        [
          'jobs:',
          '  static:',
          '  coverage:',
          '  all-checks-passed:',
          '    needs: [static, coverage]',
          '    if: ${{ !cancelled() }}',
          '    steps:',
          '      - name: Fail',
          '        if: >-',
          "          needs.static.result != 'success' ||",
          "          needs.coverage.result == 'failure' ||",
          "          needs.coverage.result == 'cancelled'",
          '        run: exit 1',
        ].join('\n'),
      ],
    ];
    for (const [label, sample] of acpNegFixtures) {
      if (validateAllChecksPassed(sample).length === 0) {
        problems.push(`[selftest] 反例未被检出：all-checks-passed ${label} 时仍放行`);
      }
    }

    // 分片隔离与安全解析守卫：
    //   1) vitest.config.ts 严禁全局读取 CS_VITEST_SHARD（防串扰接缝包/定向单测/dist 冒烟）；
    //   2) parseVitestShard 对合法/越界/大整数溢出 fail-closed；
    //   3) resolveGateEnv 在 Windows 混合大小写环境下彻底剥离 CS_VITEST_SHARD（即使 gate.env 试图注入）与重键；
    //   4) 派生检查全部门禁（含 buildEngineUpgradeGates 动态门禁）：仅 GATES.test 允许 --shard。
    const vitestCfgSrc = readFileSync(join(ROOT, 'vitest.config.ts'), 'utf8');
    if (/\bprocess\.env\.CS_VITEST_SHARD\b/u.test(vitestCfgSrc)) {
      problems.push('[selftest] vitest.config.ts 不得全局读取 process.env.CS_VITEST_SHARD（应仅由 run-gates.mjs 对 GATES.test 传 CLI --shard）');
    }
    if (parseVitestShard(' 01/04 ')?.spec !== '1/4' || parseVitestShard('') !== null) {
      problems.push('[selftest] parseVitestShard 合法输入解析异常');
    }
    if (readEnvCaseInsensitive({ CS_VITEST_SHARD: '2/4', cs_vitest_shard: undefined }, 'CS_VITEST_SHARD') !== '2/4') {
      problems.push('[selftest] readEnvCaseInsensitive 被后置 undefined 键覆盖');
    }
    for (const badShard of ['0/4', '5/4', '1/0', 'abc', '1/999999999999999999999999999999']) {
      let rejected = false;
      try {
        parseVitestShard(badShard);
      } catch (err) {
        rejected = err instanceof RangeError;
      }
      if (!rejected) {
        problems.push(`[selftest] parseVitestShard 未拒绝非法分片：${badShard}`);
      }
    }
    const mixedCaseEnv = resolveGateEnv(
      { env: { custom_drop: undefined, Custom_Keep: 'ok', cs_vitest_shard: '1/4' } },
      {
        baseEnv: {
          cs_vitest_shard: '2/4',
          CS_VITEST_SHARD: '2/4',
          cs_target_engine: 'old',
          CUSTOM_DROP: 'stale',
          custom_keep: 'old',
          PATH: 'C:\\Windows',
        },
        engine: 'codex',
      },
    );
    const mixedKeysLower = Object.keys(mixedCaseEnv).map((k) => k.toLowerCase());
    if (
      mixedKeysLower.includes('cs_vitest_shard') ||
      mixedKeysLower.includes('custom_drop') ||
      mixedCaseEnv.CS_TARGET_ENGINE !== 'codex' ||
      'cs_target_engine' in mixedCaseEnv ||
      mixedCaseEnv.Custom_Keep !== 'ok' ||
      'custom_keep' in mixedCaseEnv
    ) {
      problems.push(`[selftest] resolveGateEnv 大小写去重或删键异常：${JSON.stringify(mixedCaseEnv)}`);
    }
    const tiersForCheck = readEngineTiers(ROOT);
    const firstEngine = [...tiersForCheck.keys()][0] ?? 'claude';
    const dynamicGates = {
      ...buildEngineUpgradeGates({
        scope: { mode: 'single-engine', engines: [firstEngine], tier: tiersForCheck.get(firstEngine) ?? 1 },
        tiers: tiersForCheck,
      }).extraGates,
      ...buildEngineUpgradeGates({
        scope: { mode: 'shared-core', engines: [...tiersForCheck.keys()], tier: 1 },
        tiers: tiersForCheck,
      }).extraGates,
    };
    const allKnownGates = { ...GATES, ...dynamicGates };
    const sampleShard = parseVitestShard('2/4');
    const shardedBase = { CS_VITEST_SHARD: '2/4', cs_vitest_shard: '2/4' };
    for (const [name, gateDef] of Object.entries(allKnownGates)) {
      const inv = resolveGateInvocation(gateDef, { baseEnv: shardedBase, shard: sampleShard });
      const leakedShardEnv = Object.keys(inv.env).some((k) => k.toLowerCase() === 'cs_vitest_shard');
      if (leakedShardEnv) {
        problems.push(`[selftest] 门禁 ${name} 的子进程环境仍残留 CS_VITEST_SHARD`);
      }
      const hasShardArg = inv.args.some((a) => String(a).startsWith('--shard='));
      if (name === 'test') {
        if (!hasShardArg || !inv.args.includes('--shard=2/4')) {
          problems.push(`[selftest] GATES.test 未追加 CLI --shard=2/4（实际 args：${inv.args.join(' ')}）`);
        }
      } else if (gateDef.allowShard || hasShardArg) {
        problems.push(`[selftest] 非 test 门禁 ${name} 不应允许分片（allowShard=${gateDef.allowShard}，args=${inv.args.join(' ')}）`);
      }
    }
    // CI 各 lane 的并集必须覆盖 ci-all 的每一条门禁。
    const coverageGap = (laneAggregates, allGates) => {
      const covered = new Set(laneAggregates.flatMap((a) => planGates([a])));
      return allGates.filter((g) => !covered.has(g));
    };
    const all = planGates(['ci-all']);
    const missing = coverageGap(uniq, all);
    if (missing.length) {
      problems.push(`[selftest] ci-all 含 CI 未覆盖的门禁：${missing.join(', ')}`);
    }
    // 反例自检（可失败性）：用**合成门禁名**证明覆盖判据真的会报「未覆盖」。
    // 不能靠「从真实 CI 调用里摘掉 platform」构造反例：一旦 platform 门禁并进 ci-static，
    // 摘掉 lane 后并集仍然全覆盖，反例永远报红（假红）。合成名不依赖真实裁剪。
    if (coverageGap(uniq, ['__selftest_uncovered_gate__']).join() !== '__selftest_uncovered_gate__') {
      problems.push('[selftest] 反例未被检出：覆盖判据对未覆盖的合成门禁仍报全覆盖');
    }
  } catch (err) {
    problems.push(`[selftest] 无法核对 CI 口径：${err.message}`);
  }

  // 9) 改动面声明门禁必须真的接进静态 lane（否则「默认声明文件按会话隔离」修完没人守）。
  //    反例自检：把该门禁从声明里摘掉，判据必须报红 —— 证明这条接线不是永远绿的摆设。
  {
    const wired = planGates(['ci-static']).includes('scope:selftest');
    if (!wired) problems.push('[selftest] scope:selftest 未接进 ci-static（改动面声明门禁无人守）');
    const gate = GATES['scope:selftest'];
    if (!gate) problems.push('[selftest] scope:selftest 门禁未声明');
    else {
      // 声明了却指向不存在的脚本 = 假接线：必须真去磁盘核对目标文件。
      const script = gate.args?.find((a) => String(a).endsWith('.mjs'));
      if (!script || !existsSync(join(ROOT, script))) {
        problems.push(`[selftest] scope:selftest 指向的脚本不存在：${script}`);
      }
    }
    // 反例自检（可失败性）：把同一「接线判据」抽成对列表求值的检测器，
    // 对真实聚合必须为真、对「摘掉该门禁」的聚合必须为假 —— 证明它不是一个恒真摆设。
    const detectsScopeGate = (list) => list.includes('scope:selftest');
    const prunedList = AGGREGATES['ci-static'].filter((g) => g !== 'scope:selftest');
    if (prunedList.length === AGGREGATES['ci-static'].length) {
      problems.push('[selftest] 反例构造失败：摘除后列表长度未变');
    }
    if (detectsScopeGate(prunedList)) {
      problems.push('[selftest] 反例未被检出：摘掉 scope:selftest 后检测器仍报已接线');
    }
    if (!detectsScopeGate(AGGREGATES['ci-static'])) {
      problems.push('[selftest] 检测器对真实聚合报未接线（判据与声明脱节）');
    }
  }

  // 10) ★ selftest 可达性：`typecheck:web` 链上每个支持 --selftest 的守卫，都必须在
  //     ci-static 里有对应的 selftest 门禁。孤儿自检 =「自检写了但没人跑」，门禁瞎了
  //     也不会有人知道（契约 205）。守卫集合从 package.json 派生：新增守卫不接门禁
  //     就会当场变红，无需维护第二份名单。
  {
    let guards = [];
    try {
      guards = typecheckWebGuardScripts();
    } catch (err) {
      problems.push(`[selftest] 无法从 package.json 派生 typecheck:web 守卫链：${err.message}`);
    }
    if (!guards.length) problems.push('[selftest] typecheck:web 链上未派生到任何守卫脚本（扫描面为空）');
    const capable = [];
    for (const script of guards) {
      const cap = guardSelftestCapability(script);
      if (cap === null) problems.push(`[selftest] typecheck:web 链上的守卫不存在：${script}`);
      else if (cap) capable.push(script);
    }
    if (!capable.length) problems.push('[selftest] typecheck:web 链上没有任何支持 --selftest 的守卫（扫描面为空）');
    const ciStatic = AGGREGATES['ci-static'] ?? [];
    const missing = missingSelftestWiring(GATES, ciStatic, capable);
    if (missing.length) {
      problems.push(
        `[selftest] 以下守卫支持 --selftest 但未接进 ci-static 的 selftest 门禁：${missing.join(', ')}`,
      );
    }
    // 反例自检（可失败性）：摘掉 ui:selftest 后同一判据必须报出 ui-guard.mjs。
    // 门禁名由 args 反查（不写死门禁名），摘除后列表长度必须真的变短。
    const uiGate = selftestGateFor(GATES, 'scripts/ui-guard.mjs');
    if (!uiGate) {
      problems.push('[selftest] ui-guard 没有对应的 selftest 门禁（反例样本缺失）');
    } else {
      const pruned = ciStatic.filter((g) => g !== uiGate);
      if (pruned.length === ciStatic.length) {
        problems.push(`[selftest] 反例构造失败：${uiGate} 不在 ci-static 里（摘除后长度未变）`);
      }
      if (!missingSelftestWiring(GATES, pruned, ['scripts/ui-guard.mjs']).includes('scripts/ui-guard.mjs')) {
        problems.push(`[selftest] 反例未被检出：摘掉 ${uiGate} 后可达性判据仍报已接线`);
      }
    }
    // 反方向：所有 selftest 门禁都必须指向磁盘上真实存在的脚本（防「声明了假接线」）。
    for (const [name, gate] of Object.entries(GATES)) {
      const args = gate.args ?? [];
      if (!args.includes('--selftest')) continue;
      const script = args.find((a) => String(a).endsWith('.mjs') || /^scripts\/.+\.cjs$/.test(String(a)));
      if (!script || !existsSync(join(ROOT, script))) {
        problems.push(`[selftest] 门禁 ${name} 的 --selftest 指向的脚本不存在：${script}`);
      }
    }
  }

  // 11) 调度器自身自检与 pre-commit 正文守卫必须接进 ci-static —— 这两类门禁守的是
  //     「门禁编排」与「钩子正文」，不接进静态 lane 就等于没人跑（契约 344）。
  {
    const ciStatic = AGGREGATES['ci-static'] ?? [];
    for (const name of ['gates:selftest', 'precommit:guard', 'precommit:selftest']) {
      if (!GATES[name]) problems.push(`[selftest] 门禁 ${name} 未声明`);
      else if (!ciStatic.includes(name)) problems.push(`[selftest] ${name} 未接进 ci-static`);
    }
  }

  // 12) ★ 运行时语义（契约 203/205①）：必须真正执行 runAggregates，否则把它换成
  //     `return true` 的变异体仍会全绿（BP-PROC-001 同类）。用合成门禁表 + fake runner，
  //     不 spawn 真实进程。
  let runtimeFixtures = 0;
  {
    const runSynthetic = async (aggregate, gateTable, { failFast = true, concurrency = 1 } = {}) => {
      runtimeFixtures++;
      const executed = [];
      const ok = await runAggregates([aggregate], {
        failFast,
        concurrency,
        gateTable,
        aggregates: { [aggregate]: Object.keys(gateTable) },
        runner: async (name) => {
          executed.push(name);
          return { ok: !gateTable[name].__fail, code: gateTable[name].__fail ? 1 : 0, ms: 1 };
        },
        log: () => {},
      });
      return { ok, executed };
    };
    const gate = (extra = {}) => ({ cmd: 'x', args: [], label: 'synthetic', ...extra });

    const transitive = await runSynthetic('agg', {
      a: gate({ __fail: true }),
      b: gate({ needs: ['a'] }),
      c: gate({ needs: ['b'] }),
      d: gate(),
    }, { failFast: false });
    if (transitive.executed.join() !== 'a,d') {
      problems.push(`[selftest] needs 传递跳过失效：期望执行 a,d，实际 ${transitive.executed.join()}`);
    }
    if (transitive.ok !== false) problems.push('[selftest] needs 传递跳过应返回 false');

    const sameLayer = await runSynthetic('agg', {
      f1: gate({ __fail: true }),
      f2: gate(),
      f3: gate(),
      f4: gate(),
      f5: gate(),
      f6: gate(),
    }, { failFast: true, concurrency: 2 });
    if (sameLayer.executed.join() !== 'f1,f2') {
      problems.push(`[selftest] failFast 同层批次未取消：期望执行 f1,f2，实际 ${sameLayer.executed.join()}`);
    }
    if (sameLayer.ok !== false) problems.push('[selftest] failFast 同层批次有失败时必须返回 false');

    const soft = await runSynthetic('agg', {
      a: gate({ __fail: true, allowFailure: true }),
      b: gate({ needs: ['a'] }),
    });
    if (soft.executed.join() !== 'a,b' || soft.ok !== true) {
      problems.push(`[selftest] allowFailure 下游应照跑：执行 ${soft.executed.join()}，ok=${soft.ok}`);
    }

    const allowFailureSkipped = await runSynthetic('agg', {
      a: gate({ __fail: true }),
      b: gate({ needs: ['a'], allowFailure: true }),
      c: gate({ needs: ['b'] }),
    }, { failFast: false });
    if (allowFailureSkipped.executed.join() !== 'a' || allowFailureSkipped.ok !== false) {
      problems.push(`[selftest] 被跳过的 allowFailure 依赖必须传递跳过：执行 ${allowFailureSkipped.executed.join()}，ok=${allowFailureSkipped.ok}`);
    }

    const afterSoft = await runSynthetic('agg', {
      a: gate({ __fail: true }),
      b: gate({ after: ['a'] }),
    }, { failFast: false });
    if (afterSoft.executed.join() !== 'a,b' || afterSoft.ok !== false) {
      problems.push(`[selftest] after 前驱失败应照跑：执行 ${afterSoft.executed.join()}，ok=${afterSoft.ok}`);
    }

    const allGreen = await runSynthetic('agg', { a: gate(), b: gate(), c: gate() });
    if (allGreen.executed.join() !== 'a,b,c' || allGreen.ok !== true) {
      problems.push(`[selftest] 全绿路径异常：执行 ${allGreen.executed.join()}，ok=${allGreen.ok}`);
    }

    const ciAll = await runSynthetic('ci-all', { a: gate({ __fail: true }), b: gate() });
    if (ciAll.executed.join() !== 'a,b') {
      problems.push(`[selftest] ci-all 应一次跑齐（failFast 关闭）：期望执行 a,b，实际 ${ciAll.executed.join()}`);
    }
    if (ciAll.ok !== false) problems.push('[selftest] ci-all 有硬失败时必须返回 false');

    // 分片调度运行时夹具：主分片 1/4 顺序跑 test(--shard=1/4) 后跑 perf:budget；次分片 2/4 略过 perf:budget；
    // 单跑 perf:budget 无视环境中的 CS_VITEST_SHARD；非法分片立即抛 RangeError。
    const runBehaviorShardFixture = async (aggName, envObj) => {
      runtimeFixtures++;
      const calls = [];
      const ok = await runAggregates([aggName], {
        env: envObj,
        concurrency: 4,
        gateTable: {
          test: gate({ cmd: 'npm', args: ['test'], allowShard: true }),
          'perf:budget': gate({ cmd: 'node', args: ['vitest.mjs', 'run', 'p.test.ts'], shardOnlyIndex: 1, runAfterIfPresent: ['test'] }),
        },
        aggregates: {
          'ci-behavior': ['test', 'perf:budget'],
          'perf:budget': ['perf:budget'],
        },
        runner: async (name, gateDef, opts) => {
          const inv = resolveGateInvocation(gateDef, opts);
          calls.push({ name, args: inv.args });
          return { ok: true, code: 0, ms: 1 };
        },
        log: () => {},
      });
      return { ok, calls };
    };
    const shard1 = await runBehaviorShardFixture('ci-behavior', { CS_VITEST_SHARD: '1/4' });
    if (
      !shard1.ok ||
      shard1.calls.map((c) => c.name).join() !== 'test,perf:budget' ||
      !shard1.calls[0].args.includes('--shard=1/4') ||
      shard1.calls[1].args.some((a) => String(a).startsWith('--shard='))
    ) {
      problems.push(`[selftest] ci-behavior 主分片 1/4 调度异常：${JSON.stringify(shard1)}`);
    }
    const shard2 = await runBehaviorShardFixture('ci-behavior', { CS_VITEST_SHARD: '2/4' });
    if (
      !shard2.ok ||
      shard2.calls.map((c) => c.name).join() !== 'test' ||
      !shard2.calls[0].args.includes('--shard=2/4')
    ) {
      problems.push(`[selftest] ci-behavior 次分片 2/4 应只跑 test 并略过 perf:budget：${JSON.stringify(shard2)}`);
    }
    const standalonePerf = await runBehaviorShardFixture('perf:budget', { CS_VITEST_SHARD: '2/4' });
    if (
      !standalonePerf.ok ||
      standalonePerf.calls.map((c) => c.name).join() !== 'perf:budget' ||
      standalonePerf.calls[0].args.some((a) => String(a).startsWith('--shard='))
    ) {
      problems.push(`[selftest] 单跑 perf:budget 不应受 CS_VITEST_SHARD 影响：${JSON.stringify(standalonePerf)}`);
    }
    let badShardRejected = false;
    try {
      await runBehaviorShardFixture('ci-behavior', { CS_VITEST_SHARD: '5/4' });
    } catch (err) {
      badShardRejected = err instanceof RangeError;
    }
    if (!badShardRejected) {
      problems.push('[selftest] ci-behavior 遇到非法 CS_VITEST_SHARD=5/4 时未 fail-closed 报错');
    }
    let badShardOnPerfRejected = false;
    try {
      await runBehaviorShardFixture('perf:budget', { CS_VITEST_SHARD: 'bad' });
    } catch (err) {
      badShardOnPerfRejected = err instanceof RangeError;
    }
    if (!badShardOnPerfRejected) {
      problems.push('[selftest] 非分片聚合遇到非法 CS_VITEST_SHARD=bad 时未全局 fail-closed 报错');
    }
  }

  // 13) 引擎兼容性/录制器 selftest 必须接进 ci-static —— 它们不在 typecheck:web 链上，
  //     第 10 条派生式可达性覆盖不到，不单独守就会变成孤儿自检。
  {
    const required = ['engine-compatibility:selftest', 'engine-wire-recorder:selftest'];
    const ciStatic = AGGREGATES['ci-static'] ?? [];
    const missingWiring = (list) => required.filter((name) => !list.includes(name));
    const missing = missingWiring(ciStatic);
    if (missing.length) {
      problems.push(`[selftest] 以下自检门禁未接进 ci-static：${missing.join(', ')}`);
    }
    for (const name of required) {
      const gate = GATES[name];
      if (!gate) {
        problems.push(`[selftest] 门禁 ${name} 未声明`);
        continue;
      }
      const script = (gate.args ?? []).find((arg) => String(arg).endsWith('.mjs'));
      if (!script || !existsSync(join(ROOT, script))) {
        problems.push(`[selftest] 门禁 ${name} 的脚本不存在：${script}`);
      } else if (!readFileSync(join(ROOT, script), 'utf8').includes('--selftest')) {
        problems.push(`[selftest] 门禁 ${name} 的脚本未声明 --selftest：${script}`);
      }
    }
    // 反例自检（可失败性）：摘掉一条后同一判据必须报出。
    const pruned = ciStatic.filter((name) => name !== 'engine-compatibility:selftest');
    if (pruned.length === ciStatic.length) {
      problems.push('[selftest] 反例构造失败：engine-compatibility:selftest 不在 ci-static 里');
    } else if (missingWiring(pruned).length === 0) {
      problems.push('[selftest] 反例未被检出：摘掉 engine-compatibility:selftest 后仍报已接线');
    }
  }

  // 14) ★ 真实引擎兼容性门禁（非 selftest）必须接进 ci-static，且「摘掉真实 guard」
  //     必须在运行时语义里被检出。只接 selftest 的 lane 是假绿：判据自检通过，
  //     但**仓库从未被真实扫描**（2026-11 P0-4 的原始缺口）。
  {
    const required = [
      'engine-compatibility-guard',
      'conformance-provenance',
      'conformance-provenance:selftest',
      'engine-coverage-truth',
      'engine-coverage-truth:selftest',
      'engine-doctor:selftest',
      'engine-protocol-diff:selftest',
      'engine-capability-evidence:guard',
      'engine-capability-evidence:selftest',
    ];
    const ciStatic = AGGREGATES['ci-static'] ?? [];
    const missingWiring = (list) => required.filter((name) => !list.includes(name));
    const missing = missingWiring(ciStatic);
    if (missing.length) {
      problems.push(`[selftest] 真实引擎兼容性门禁未接进 ci-static：${missing.join(', ')}`);
    }
    for (const name of required) {
      const gate = GATES[name];
      if (!gate) {
        problems.push(`[selftest] 门禁 ${name} 未声明`);
        continue;
      }
      const script = (gate.args ?? []).find((arg) => String(arg).endsWith('.mjs'));
      if (!script || !existsSync(join(ROOT, script))) {
        problems.push(`[selftest] 门禁 ${name} 的脚本不存在：${script}`);
        continue;
      }
      // 真实门禁不得掺 --selftest：那会把「扫仓库」悄悄退化成「只跑合成反例」。
      if (!name.endsWith(':selftest') && (gate.args ?? []).includes('--selftest')) {
        problems.push(`[selftest] 真实门禁 ${name} 带了 --selftest（扫描面被 selftest 替代）`);
      }
    }
    // 接线判据的反例：摘掉真实 guard 后必须报出（不是恒真假绿）。
    const pruned = ciStatic.filter((name) => name !== 'engine-compatibility-guard');
    if (pruned.length === ciStatic.length) {
      problems.push('[selftest] 反例构造失败：engine-compatibility-guard 不在 ci-static 里');
    } else if (!missingWiring(pruned).includes('engine-compatibility-guard')) {
      problems.push('[selftest] 反例未被检出：摘掉真实 guard 后仍报已接线');
    }

    // 运行时语义（真跑 runAggregates，fake runner 不 spawn）：
    //   · 保留真实 guard 且它失败 → 聚合必须红（它确实承载结果）；
    //   · 摘掉它 → 全绿（证明「摘掉」只能被上面的接线判据拦住）。
    const runRealDeclaration = async (list) => {
      runtimeFixtures++;
      return runAggregates(['ci-static'], {
        failFast: false,
        concurrency: 8,
        gateTable: GATES,
        aggregates: { 'ci-static': list },
        runner: async (name) => ({
          ok: name !== 'engine-compatibility-guard',
          code: name === 'engine-compatibility-guard' ? 1 : 0,
          ms: 1,
        }),
        log: () => {},
      });
    };
    if (await runRealDeclaration(ciStatic)) {
      problems.push('[selftest] 真实 guard 失败时 ci-static 聚合未变红');
    }
    if (ciStatic.includes('engine-compatibility-guard')) {
      if (!(await runRealDeclaration(pruned))) {
        problems.push('[selftest] 摘掉真实 guard 后 fake runner 仍红（运行时反例构造失效）');
      }
    }
  }

  // 15) 单引擎升级门禁聚合（engine-upgrade）、ENGINE_TIER 联动与差异化触发自检
  {
    const upgradeGates = planGates(['engine-upgrade']);
    if (
      !upgradeGates.includes('engine-protocol-diff:selftest') ||
      !upgradeGates.includes('engine-doctor:selftest') ||
      !upgradeGates.includes('engine-capability-evidence:guard') ||
      !upgradeGates.includes('engine-capability-evidence:selftest')
    ) {
      problems.push('[selftest] engine-upgrade 聚合缺少核心升级门禁');
    }
    const checkCapEvidenceGateDecl = (gateTable) => {
      const guard = gateTable['engine-capability-evidence:guard'];
      const self = gateTable['engine-capability-evidence:selftest'];
      const guardArgs = Array.isArray(guard?.args) ? guard.args : [];
      const selfArgs = Array.isArray(self?.args) ? self.args : [];
      return (
        guardArgs.length === 2 &&
        guardArgs[0] === 'scripts/engine-capability-evidence.mjs' &&
        guardArgs[1] === '--check' &&
        selfArgs.length === 2 &&
        selfArgs[0] === 'scripts/engine-capability-evidence.mjs' &&
        selfArgs[1] === '--selftest'
      );
    };
    if (!checkCapEvidenceGateDecl(GATES)) {
      problems.push('[selftest] engine-capability-evidence 门禁声明参数未严格指向 --check / --selftest');
    }
    const degradedGates = {
      ...GATES,
      'engine-capability-evidence:guard': {
        ...GATES['engine-capability-evidence:guard'],
        args: ['scripts/engine-capability-evidence.mjs', '--help'],
      },
    };
    if (checkCapEvidenceGateDecl(degradedGates)) {
      problems.push('[selftest] 反例失败：--check → --help 退化门禁未被检出');
    }
    const extraHelpGuard = {
      ...GATES,
      'engine-capability-evidence:guard': {
        ...GATES['engine-capability-evidence:guard'],
        args: ['scripts/engine-capability-evidence.mjs', '--check', '--help'],
      },
    };
    if (checkCapEvidenceGateDecl(extraHelpGuard)) {
      problems.push('[selftest] 反例失败：guard 附带多余参数 [--check, --help] 未被检出');
    }
    const extraHelpSelftest = {
      ...GATES,
      'engine-capability-evidence:selftest': {
        ...GATES['engine-capability-evidence:selftest'],
        args: ['scripts/engine-capability-evidence.mjs', '--selftest', '--help'],
      },
    };
    if (checkCapEvidenceGateDecl(extraHelpSelftest)) {
      problems.push('[selftest] 反例失败：selftest 附带多余参数 [--selftest, --help] 未被检出');
    }
    const fullMatrixBuild = buildEngineUpgradeGates({
      scope: { mode: 'shared-core', engines: [...readEngineTiers(ROOT).keys()], tier: 1 },
      tiers: readEngineTiers(ROOT),
      afterGate: 'engine-compatibility-guard',
    });
    if (
      !fullMatrixBuild.extraGates['engine-upgrade:contracts-full']?.args?.includes(
        'test/conformance/capability.subagentCard.test.ts',
      )
    ) {
      problems.push('[selftest] engine-upgrade:contracts-full 缺少 test/conformance/capability.subagentCard.test.ts');
    }
    const parsed = parseRunGatesArgs(['engine-upgrade', '--engine', 'kimi', '--no-fail-fast']);
    if (parsed.engine !== 'kimi' || parsed.names.join() !== 'engine-upgrade' || parsed.failFast !== false) {
      problems.push(`[selftest] parseRunGatesArgs 解析异常：${JSON.stringify(parsed)}`);
    }
    const parsedEq = parseRunGatesArgs(['--engine=pi', 'engine-upgrade']);
    if (parsedEq.engine !== 'pi' || parsedEq.names.join() !== 'engine-upgrade') {
      problems.push(`[selftest] parseRunGatesArgs (--engine=) 解析异常：${JSON.stringify(parsedEq)}`);
    }
    let missingEngineThrew = false;
    try {
      parseRunGatesArgs(['engine-upgrade', '--engine']);
    } catch {
      missingEngineThrew = true;
    }
    if (!missingEngineThrew) problems.push('[selftest] --engine 缺参未被检出');

    const tiers = readEngineTiers(ROOT);
    let unknownEngineThrew = false;
    try {
      classifyEngineUpgradeScope({ engine: 'unknown-engine-xyz', changedFiles: [], tiers });
    } catch {
      unknownEngineThrew = true;
    }
    if (!unknownEngineThrew) problems.push('[selftest] --engine 未知引擎名未被拒绝');

    // Tier 1 单引擎定向 vs Tier 2 单引擎定向 vs 共享核升级
    const kimiScope = classifyEngineUpgradeScope({ engine: 'kimi', changedFiles: [], tiers });
    const kimiBuild = buildEngineUpgradeGates({ scope: kimiScope, tiers, afterGate: 'engine-compatibility-guard' });
    if (
      kimiScope.mode !== 'single-engine' ||
      kimiScope.tier !== 1 ||
      !kimiBuild.extraGates['engine-upgrade:decoder']?.args?.includes('src/main/engine/kimi/kimiWireDecoder.test.ts') ||
      !kimiBuild.extraGates['engine-upgrade:replay']?.args?.includes('test/snapshot/kimi.replay.test.ts') ||
      !kimiBuild.extraGates['engine-upgrade:smoke']?.args?.includes('kimi · ') ||
      !kimiBuild.extraGates['engine-upgrade:invariants']?.args?.includes('test/conformance/capability.conformance.test.ts') ||
      !kimiBuild.extraGates['engine-upgrade:invariants']?.args?.includes('test/conformance/capability.subagentCard.test.ts')
    ) {
      problems.push('[selftest] --engine kimi 定向选测未准确锁定 Tier 1 解码/回放/装配冒烟/一致性');
    }

    const piScope = classifyEngineUpgradeScope({ engine: 'pi', changedFiles: [], tiers });
    const piBuild = buildEngineUpgradeGates({ scope: piScope, tiers, afterGate: 'engine-compatibility-guard' });
    if (
      piScope.mode !== 'single-engine' ||
      piScope.tier !== 2 ||
      !piBuild.extraGates['engine-upgrade:decoder']?.args?.includes('src/main/engine/pi/piWireDecoder.test.ts') ||
      piBuild.extraGates['engine-upgrade:invariants']?.args?.includes('test/conformance/capability.conformance.test.ts')
    ) {
      problems.push('[selftest] --engine pi 未按 Tier 2 差异化精简外围契约检查');
    }

    const isolatedChanged = classifyEngineUpgradeScope({
      changedFiles: ['src/main/engine/dsh/dshWireDecoder.ts', 'test/snapshots/dsh/basic-turn/wire.jsonl'],
      tiers,
    });
    if (isolatedChanged.mode !== 'single-engine' || isolatedChanged.engines[0] !== 'dsh') {
      problems.push(`[selftest] 单引擎目录改动自动识别失败：${JSON.stringify(isolatedChanged)}`);
    }

    for (const coreFile of [
      'src/main/engine/ir/canonicalKernel.ts',
      'src/main/engine/SessionManager.ts',
      'src/main/engine/engineRegistry.ts',
      'src/main/engine/acp/acpTurnDriver.ts',
    ]) {
      const esc = classifyEngineUpgradeScope({ changedFiles: [coreFile], tiers });
      if (esc.mode !== 'shared-core' || esc.engines.length !== tiers.size) {
        problems.push(`[selftest] 共享核改动 ${coreFile} 未触发全量（${tiers.size} 引擎）：${JSON.stringify(esc)}`);
      }
    }

    // 运行时夹具：--engine kimi vs 共享核全量 + 失败必红反例
    const runUpgradeFixture = async ({ targetEngine, files, failGate }) => {
      runtimeFixtures++;
      const executed = [];
      const capturedArgs = {};
      const capturedEngine = [];
      const ok = await runAggregates(['engine-upgrade'], {
        failFast: false,
        concurrency: 8,
        engine: targetEngine,
        changedFiles: files,
        tiers,
        gateTable: GATES,
        aggregates: AGGREGATES,
        runner: async (name, gate, opts) => {
          executed.push(name);
          capturedArgs[name] = gate.args ?? [];
          capturedEngine.push(opts?.engine);
          const bad = failGate && name === failGate;
          return { ok: !bad, code: bad ? 1 : 0, ms: 1 };
        },
        log: () => {},
      });
      return { ok, executed, capturedArgs, capturedEngine };
    };

    const kimiRun = await runUpgradeFixture({ targetEngine: 'kimi', files: [] });
    if (
      !kimiRun.ok ||
      !kimiRun.executed.includes('engine-upgrade:decoder') ||
      !kimiRun.executed.includes('engine-upgrade:replay') ||
      !kimiRun.executed.includes('engine-upgrade:smoke') ||
      !kimiRun.executed.includes('engine-upgrade:invariants') ||
      kimiRun.executed.includes('engine-upgrade:replay-all9') ||
      kimiRun.capturedEngine.some((e) => e !== 'kimi')
    ) {
      problems.push(`[selftest] 运行时 --engine kimi 未执行单引擎 4 步定向门禁：${kimiRun.executed.join(', ')}`);
    }

    const coreRun = await runUpgradeFixture({ files: ['src/main/engine/ir/kernel.ts'] });
    if (
      !coreRun.ok ||
      !coreRun.executed.includes('engine-upgrade:decoders-core') ||
      !coreRun.executed.includes('engine-upgrade:replay-all9') ||
      !coreRun.executed.includes('engine-upgrade:contracts-full') ||
      coreRun.executed.includes('engine-upgrade:smoke')
    ) {
      problems.push(`[selftest] 运行时共享核变更未触发全 9 引擎门禁：${coreRun.executed.join(', ')}`);
    }

    const failSmoke = await runUpgradeFixture({
      targetEngine: 'kimi',
      files: [],
      failGate: 'engine-upgrade:smoke',
    });
    if (failSmoke.ok) {
      problems.push('[selftest] 反例未被检出：engine-upgrade:smoke 失败时聚合仍返回 ok=true');
    }

    const failReplayAll = await runUpgradeFixture({
      files: ['src/main/engine/SessionManager.ts'],
      failGate: 'engine-upgrade:replay-all9',
    });
    if (failReplayAll.ok) {
      problems.push('[selftest] 反例未被检出：engine-upgrade:replay-all9 失败时聚合仍返回 ok=true');
    }
  }

  if (runtimeFixtures !== 18) problems.push(`[selftest] 运行时夹具未执行（期望 18 组，实际 ${runtimeFixtures}）`);
  if (problems.length) {
    console.error('[gates] selftest 失败：');
    for (const p of problems) console.error('  ✗ ' + p);
    process.exit(1);
  }
  console.log(
    `[gates] selftest 通过：分层/成环/闭包判定正确；${Object.keys(AGGREGATES).length} 个聚合、` +
      `${Object.keys(GATES).length} 条门禁声明完整；运行时语义 ${runtimeFixtures} 组夹具通过。`,
  );
}

// -------------------------------------------------------------------- main

function parseRunGatesArgs(argv) {
  const names = [];
  let failFast = true;
  let list = false;
  let selftest = false;
  let engine;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--selftest') selftest = true;
    else if (a === '--list') list = true;
    else if (a === '--no-fail-fast') failFast = false;
    else if (a === '--engine') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) throw new Error('--engine 缺少引擎名');
      engine = val;
    } else if (a.startsWith('--engine=')) {
      const val = a.slice('--engine='.length);
      if (!val) throw new Error('--engine 缺少引擎名');
      engine = val;
    } else if (!a.startsWith('-')) {
      names.push(a);
    }
  }
  return { names, failFast, list, selftest, engine };
}

const argv = process.argv.slice(2);
try {
  const parsed = parseRunGatesArgs(argv);
  if (parsed.selftest) await cmdSelftest();
  else if (parsed.list) cmdList();
  else {
    if (!parsed.names.length) {
      console.error('[gates] 用法：node scripts/run-gates.mjs <聚合> [...] [--engine <id>] [--no-fail-fast]');
      console.error(`[gates] 可用聚合：${Object.keys(AGGREGATES).join(', ')}`);
      process.exit(2);
    }
    if (parsed.engine !== undefined && !readEngineTiers(ROOT).has(parsed.engine)) {
      throw new Error(`未知引擎：${parsed.engine}（可用：${[...readEngineTiers(ROOT).keys()].join(', ')}）`);
    }
    const ok = await runAggregates(parsed.names, {
      failFast: parsed.failFast,
      concurrency: Number(process.env.CS_GATES_CONCURRENCY) || undefined,
      engine: parsed.engine,
    });
    process.exit(ok ? 0 : 1);
  }
} catch (err) {
  console.error(`[gates] ${err.message}`);
  process.exit(1);
}
