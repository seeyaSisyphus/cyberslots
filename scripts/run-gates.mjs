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
import { spawn } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

/** 一条门禁。`cmd`/`args` 直接给出，不解析 shell 字符串（跨平台无歧义）。 */
const GATES = {
  typecheck: {
    label: '类型检查（tsc + AST/文档守卫链）',
    cmd: process.execPath,
    args: ['node_modules/typescript/bin/tsc', '--noEmit', '-p', 'tsconfig.node.json', '--composite', 'false'],
  },
  'typecheck:web': {
    label: '类型检查 web + hooks/airspace/reuse/ui/arch-budget/agents-md/notes 守卫',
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
  'notes:selftest': {
    label: '决策记录门禁自检',
    cmd: process.execPath,
    args: ['scripts/notes-guard.mjs', '--selftest'],
  },
  'hooks:selftest': {
    label: '条件 hook 守卫自检（return 之后 / 条件块 / 短路与三元表达式）',
    cmd: process.execPath,
    args: ['scripts/hooks-guard.mjs', '--selftest'],
  },
  'reuse:selftest': {
    label: '跨端复用门禁自检（R1-R7）',
    cmd: process.execPath,
    args: ['scripts/check-reuse.mjs', '--selftest'],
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
  'deps:selftest': {
    label: '依赖方向门禁自检（D1–D7 正反例 + 棘轮三态）',
    cmd: process.execPath,
    args: ['scripts/check-deps.mjs', '--selftest'],
  },
  'engine-literals:selftest': {
    label: '引擎字面量比较棘轮自检（判据正反例 + EngineId 解析 fail-closed）',
    cmd: process.execPath,
    args: ['scripts/check-engine-literals.mjs', '--selftest'],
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
    label: 'pre-commit 钩子正文守卫（唯一命令 = staged lint，禁用重门禁）',
    cmd: process.execPath,
    args: ['scripts/precommit-guard.mjs'],
  },
  'precommit:selftest': {
    label: 'pre-commit 钩子正文守卫自检（塞 typecheck / 塞 --init / 去 --staged / 去 exec / 去 MARKER）',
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
  test: {
    label: '全量单测',
    cmd: 'npm',
    args: ['test'],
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
};

/** 命名聚合：本地与 CI 共用同一份声明。 */
const AGGREGATES = {
  'ci-static': [
    'typecheck',
    'typecheck:web',
    'typecheck:mobile',
    'typecheck:tests',
    'lint',
    'lint:selftest',
    'artifacts',
    'artifacts:selftest',
    'notes:selftest',
    'hooks:selftest',
    'reuse:selftest',
    'ui:selftest',
    'deps:selftest',
    'engine-literals:selftest',
    'contract-verify:selftest',
    'staged-typecheck:selftest',
    'arch-budget:selftest',
    'agents-md:selftest',
    'airspace:selftest',
    'airspace:allowlist',
    'scope:selftest',
    'test-policy',
    'test-policy:selftest',
    'stream-kernel:guard',
    'precommit:guard',
    'precommit:selftest',
    'gates:selftest',
    'wfcard:probe',
  ],
  'ci-behavior': ['test'],
  'ci-coverage': ['test:coverage', 'coverage:guard', 'coverage:selftest'],
  // 单跑一条：`node scripts/run-gates.mjs wfcard-probe`（改手机端卡片几何时按需跑，不必等 ci-static 全量）。
  'wfcard-probe': ['wfcard:probe'],
};
AGGREGATES['ci-all'] = [...AGGREGATES['ci-static'], ...AGGREGATES['ci-behavior'], ...AGGREGATES['ci-coverage']];

// ------------------------------------------------------------------ DAG

/**
 * 纯函数：把聚合展开成待跑门禁集合，并校验依赖闭包完整。
 *
 * 依赖若不在集合内则**报错而不是忽略** —— 静默忽略等于「依赖写了但没生效」，
 * 那正是调度器要消灭的那类漂移。
 */
function planGates(aggregateNames, gateTable = GATES) {
  const selected = new Set();
  for (const name of aggregateNames) {
    const list = AGGREGATES[name];
    if (!list) throw new Error(`未知聚合：${name}（可用：${Object.keys(AGGREGATES).join(', ')}）`);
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

// ------------------------------------------------------------------ 执行

/** 跑一条门禁；返回 {ok, code, ms}。 */
function runGate(name, gate) {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn(gate.cmd, gate.args, {
      cwd: ROOT,
      stdio: 'inherit',
      shell: false,
      // Windows 上 npm 是 .cmd，spawn 不带 shell 找不到 —— 显式走 npm.cmd。
      ...(process.platform === 'win32' && gate.cmd === 'npm' ? { shell: true } : {}),
    });
    child.on('error', (err) => {
      console.error(`[gates] ${name} 无法启动：${err.message}`);
      resolve({ ok: false, code: -1, ms: Date.now() - started });
    });
    child.on('close', (code) => resolve({ ok: code === 0, code, ms: Date.now() - started }));
  });
}

async function runAggregates(aggregateNames, { failFast = true, concurrency } = {}) {
  const names = planGates(aggregateNames);
  const layers = topoLayers(names);
  const limit = Math.max(1, concurrency ?? Math.min(4, os.cpus().length || 1));

  console.log(`[gates] 聚合：${aggregateNames.join(', ')}（${names.length} 条门禁，${layers.length} 层，并发 ${limit}）`);
  for (const [i, layer] of layers.entries()) {
    console.log(`[gates] 第 ${i + 1} 层：${layer.join(', ')}`);
  }

  const results = new Map();
  const skipped = new Set();
  let aborted = false;

  for (const layer of layers) {
    if (aborted && failFast) {
      for (const g of layer) skipped.add(g);
      continue;
    }
    // 层内按并发度切批（层内无依赖，可任意顺序）。
    for (let i = 0; i < layer.length; i += limit) {
      const batch = layer.slice(i, i + limit);
      const runnable = [];
      for (const g of batch) {
        // 只有 needs（硬依赖）失败才跳过；after（软顺序）失败不影响本门禁。
        const missing = (GATES[g].needs ?? []).filter((d) => {
          const r = results.get(d);
          return r && !r.ok && !GATES[d].allowFailure;
        });
        if (missing.length) {
          skipped.add(g);
          console.log(`[gates] 跳过 ${g}（依赖未成功：${missing.join(', ')}）`);
        } else {
          runnable.push(g);
        }
      }
      const settled = await Promise.all(
        runnable.map(async (g) => {
          console.log(`\n[gates] ▶ ${g} — ${GATES[g].label}`);
          const r = await runGate(g, GATES[g]);
          results.set(g, r);
          const soft = !r.ok && GATES[g].allowFailure;
          console.log(
            `[gates] ${r.ok ? '✓' : soft ? '⚠' : '✗'} ${g}` +
              `（${(r.ms / 1000).toFixed(1)}s，exit ${r.code}${soft ? '，允许失败' : ''}）`,
          );
          return r;
        }),
      );
      // allowFailure 的门禁不算「失败」，不触发 fail-fast。
      if (failFast && settled.some((r, i) => !r.ok && !GATES[runnable[i]].allowFailure)) aborted = true;
    }
    if (aborted && failFast) {
      for (const later of layers.slice(layers.indexOf(layer) + 1).flat()) skipped.add(later);
      break;
    }
  }

  // 汇总
  console.log('\n[gates] ===== 汇总 =====');
  let failed = 0;
  let softFailed = 0;
  for (const g of names) {
    const r = results.get(g);
    if (!r) {
      if (skipped.has(g)) console.log(`  ⊘ ${g}  跳过`);
      continue;
    }
    const soft = !r.ok && GATES[g].allowFailure;
    if (!r.ok) {
      if (soft) softFailed += 1;
      else failed += 1;
    }
    console.log(`  ${r.ok ? '✓' : soft ? '⚠' : '✗'} ${g}  ${(r.ms / 1000).toFixed(1)}s`);
  }
  const ran = results.size;
  console.log(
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
      const needs = GATES[g].needs ?? [];
      console.log(`    ${g}${needs.length ? `  ← needs: ${needs.join(', ')}` : ''}`);
    }
  }
  console.log('\n[gates] 门禁依赖图（拓扑分层）：');
  for (const name of Object.keys(AGGREGATES)) {
    const layers = topoLayers(planGates([name]));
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
function cmdSelftest() {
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
  let closureThrew = false;
  try {
    planGates(['__nonexistent__'], T);
  } catch {
    closureThrew = true;
  }
  if (!closureThrew) problems.push('[selftest] 未知聚合未被检出');

  // 4) 真实聚合必须能展开且依赖闭包完整（防止本仓声明写错）。
  for (const name of Object.keys(AGGREGATES)) {
    try {
      const planned = planGates([name]);
      topoLayers(planned);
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

  // 7) allowFailure 必须真的是布尔（写成字符串 'true' 会被当假值 → 灰度门禁静默变硬门禁）。
  for (const [name, gate] of Object.entries(GATES)) {
    if (gate.allowFailure !== undefined && typeof gate.allowFailure !== 'boolean') {
      problems.push(`[selftest] 门禁 ${name} 的 allowFailure 不是布尔值`);
    }
  }

  // 8) ★ 口径一致性：CI 各 lane 调用的聚合，其并集必须恰好等于 ci-all。
  //    这是「本地 npm run check:ci 与 CI 完全一致」的机器化判据 —— 只靠人工核对
  //    必然漂移（新增一条 lane 却忘了加进 ci-all，本地就漏跑一道门禁）。
  try {
    const ciYml = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
    const invoked = [...ciYml.matchAll(/check:ci:([a-z-]+)/g)].map((m) => m[1]);
    const uniq = [...new Set(invoked)].sort();
    const expected = ['behavior', 'coverage', 'static'];
    if (JSON.stringify(uniq) !== JSON.stringify(expected)) {
      problems.push(
        `[selftest] CI lane 聚合与预期不符：CI 调用 [${uniq.join(', ')}]，预期 [${expected.join(', ')}]`,
      );
    }
    // 三个 lane 的并集必须覆盖 ci-all 的每一条门禁。
    const union = new Set(uniq.flatMap((a) => planGates([`ci-${a}`])));
    const all = planGates(['ci-all']);
    const missing = all.filter((g) => !union.has(g));
    if (missing.length) {
      problems.push(`[selftest] ci-all 含 CI 未覆盖的门禁：${missing.join(', ')}`);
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
      const script = args.find((a) => String(a).endsWith('.mjs'));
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

  if (problems.length) {
    console.error('[gates] selftest 失败：');
    for (const p of problems) console.error('  ✗ ' + p);
    process.exit(1);
  }
  console.log(
    `[gates] selftest 通过：分层/成环/闭包判定正确；${Object.keys(AGGREGATES).length} 个聚合、` +
      `${Object.keys(GATES).length} 条门禁声明完整。`,
  );
}

// -------------------------------------------------------------------- main

const argv = process.argv.slice(2);
try {
  if (argv.includes('--selftest')) cmdSelftest();
  else if (argv.includes('--list')) cmdList();
  else {
    const names = argv.filter((a) => !a.startsWith('-'));
    if (!names.length) {
      console.error('[gates] 用法：node scripts/run-gates.mjs <聚合> [...]');
      console.error(`[gates] 可用聚合：${Object.keys(AGGREGATES).join(', ')}`);
      process.exit(2);
    }
    const ok = await runAggregates(names, {
      failFast: !argv.includes('--no-fail-fast'),
      concurrency: Number(process.env.CS_GATES_CONCURRENCY) || undefined,
    });
    process.exit(ok ? 0 : 1);
  }
} catch (err) {
  console.error(`[gates] ${err.message}`);
  process.exit(1);
}
