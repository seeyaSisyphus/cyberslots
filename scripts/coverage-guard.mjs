#!/usr/bin/env node
/**
 * coverage-guard.mjs — 覆盖率棘轮门：只许涨，不许跌。
 *
 * 为什么是棘轮而不是阈值：本仓 43 万行存量，一步到位 per-file 100% 不现实（会把门禁
 * 变成长期红灯，最后被 `--no-verify` 绕过）。棘轮的做法是**先记录当前实测基线**，门禁
 * 只拦「比基线更低」的改动 —— 存量原地不动不红，新代码让覆盖率退步就红。这样门禁
 * 从第一天起就是绿的且有意义，而不是先红半年。
 *
 * 口径按**顶层目录**（src/main、src/renderer、src/shared、mobile/src、src/preload…）
 * 分别记录，而不是一个全局百分比：全局数字会被「新增一批未覆盖文件」稀释，却看不出
 * 是哪个目录退的；分目录后告警直接指到该修的目录。
 *
 * 命令：
 *   node scripts/coverage-guard.mjs                  # 门禁：任一分区低于基线即红
 *   node scripts/coverage-guard.mjs --report         # 只读：打印当前各区实测值
 *   node scripts/coverage-guard.mjs --selftest       # 合成反例自检（证明判据真会红）
 *   node scripts/coverage-guard.mjs --update-baseline # 棘轮上调：把当前实测写成新基线
 *
 * 输入：`npm run test:coverage` 产出的 coverage/coverage-final.json（istanbul 格式）。
 * 纪律：本脚本只读覆盖率报告；`--update-baseline` 只改基线文件，且**拒绝下调**。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const REPORT = path.join(ROOT, 'coverage', 'coverage-final.json');
const BASELINE_FILE = path.join(ROOT, 'scripts', 'coverage-baseline.json');

/**
 * 分区定义：把文件路径映射到「棘轮单元」。
 *
 * 顺序即匹配顺序，先匹配到的先算 —— 故更具体的路径要排在前面。
 * 每个分区独立记基线：小目录的一次退步不会被大目录的绝对增量掩盖。
 */
const PARTITIONS = [
  { key: 'src/main', test: (f) => f.startsWith('src/main/') },
  { key: 'src/renderer', test: (f) => f.startsWith('src/renderer/') },
  { key: 'src/shared', test: (f) => f.startsWith('src/shared/') },
  // 跨端共享表现层（React 组件）：与 src/shared 分开记账，避免纯逻辑覆盖率被组件稀释。
  { key: 'src/shared-ui', test: (f) => f.startsWith('src/shared-ui/') },
  { key: 'src/preload', test: (f) => f.startsWith('src/preload/') },
  { key: 'mobile/src', test: (f) => f.startsWith('mobile/src/') },
];

// ------------------------------------------------------------------ 取数

/** 归一化路径：报告里的 key 可能是绝对路径，统一成仓库相对 posix 形式。 */
function toRelative(absPath) {
  const rel = path.relative(ROOT, absPath);
  return rel.split(path.sep).join('/');
}

/** 读 istanbul 覆盖率报告；缺失/损坏时给出可执行的提示而不是栈。 */
function readReport(file = REPORT) {
  if (!fs.existsSync(file)) {
    throw new Error(
      `缺少覆盖率报告 ${path.relative(ROOT, file)}。先运行 \`npm run test:coverage\`。`,
    );
  }
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`覆盖率报告不是合法 JSON（${path.relative(ROOT, file)}）：${err.message}`);
  }
  return data;
}

/** 单文件语句覆盖率：covered / total（无语句的文件返回 null，不计入分母）。 */
function fileStatementCoverage(entry) {
  const counts = Object.values(entry?.s ?? {});
  const total = counts.length;
  if (!total) return null;
  const covered = counts.filter((n) => n > 0).length;
  return { covered, total };
}

/**
 * 纯函数：由 istanbul 报告算出各分区的**语句覆盖率百分比**（保留 2 位）。
 *
 * 用语句覆盖率而不是行/分支：语句计数是 v8 与 istanbul 两种 provider 都稳定给出的口径，
 * 跨 provider 切换不会让基线无故漂移。
 */
function computePartitions(report) {
  const acc = new Map(PARTITIONS.map((p) => [p.key, { covered: 0, total: 0, files: 0 }]));
  for (const [absPath, entry] of Object.entries(report)) {
    const rel = toRelative(absPath);
    const part = PARTITIONS.find((p) => p.test(rel));
    if (!part) continue;
    const cov = fileStatementCoverage(entry);
    if (!cov) continue;
    const a = acc.get(part.key);
    a.covered += cov.covered;
    a.total += cov.total;
    a.files += 1;
  }
  const out = {};
  for (const [key, a] of acc) {
    out[key] = {
      percent: a.total ? Math.round((a.covered / a.total) * 10000) / 100 : 0,
      covered: a.covered,
      total: a.total,
      files: a.files,
    };
  }
  return out;
}

function readBaseline() {
  if (!fs.existsSync(BASELINE_FILE)) return null;
  try {
    return JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));
  } catch (err) {
    throw new Error(`基线文件不是合法 JSON（${path.relative(ROOT, BASELINE_FILE)}）：${err.message}`);
  }
}

/**
 * 纯函数：棘轮比较。返回每个分区的判定。
 *
 * `status`：
 *   ok        —— 与基线持平或更高
 *   regressed —— 低于基线（红）
 *   new       —— 基线里没有这个分区（新目录；首次出现即需登记，否则等于没门禁）
 */
function compare(current, baseline) {
  const base = baseline?.partitions ?? {};
  const rows = [];
  for (const key of Object.keys(current)) {
    const cur = current[key];
    const b = base[key];
    if (!b) {
      rows.push({ key, status: 'new', current: cur.percent, baseline: null });
      continue;
    }
    const status = cur.percent + 1e-9 >= b.percent ? 'ok' : 'regressed';
    rows.push({ key, status, current: cur.percent, baseline: b.percent });
  }
  return rows;
}

// ------------------------------------------------------------------ 模式

function cmdReport() {
  const current = computePartitions(readReport());
  const baseline = readBaseline();
  console.log('[coverage] 当前实测（语句覆盖率）：');
  for (const [key, v] of Object.entries(current)) {
    const b = baseline?.partitions?.[key];
    const delta = b ? (v.percent - b.percent).toFixed(2) : '—';
    console.log(
      `  ${key.padEnd(14)} ${String(v.percent).padStart(6)}%  ` +
        `(基线 ${b ? String(b.percent).padStart(6) + '%' : '   —  '}  Δ${delta})  ` +
        `${v.covered}/${v.total} 语句 / ${v.files} 文件`,
    );
  }
}

function cmdCheck() {
  const current = computePartitions(readReport());
  const baseline = readBaseline();
  if (!baseline) {
    console.error(
      `[coverage] 缺少基线 ${path.relative(ROOT, BASELINE_FILE)}。` +
        '先运行 `node scripts/coverage-guard.mjs --update-baseline` 建立基线。',
    );
    process.exit(1);
  }
  const rows = compare(current, baseline);
  const bad = rows.filter((r) => r.status !== 'ok');

  if (bad.length) {
    console.error('[coverage] 覆盖率棘轮失败：');
    for (const r of bad) {
      if (r.status === 'regressed') {
        console.error(
          `  ✗ ${r.key}  ${r.current}% < 基线 ${r.baseline}%  ` +
            `（退步 ${(r.baseline - r.current).toFixed(2)} 个百分点）`,
        );
      } else {
        console.error(`  ✗ ${r.key}  ${r.current}% 是新分区，尚未登记基线`);
      }
    }
    // GitHub Actions 原始日志需登录才能读；把退步分区抬成注解，CI 上可直接定位。
    if (process.env.GITHUB_ACTIONS === 'true') {
      for (const r of bad) {
        const detail =
          r.status === 'regressed'
            ? `${r.current}% < 基线 ${r.baseline}%（退步 ${(r.baseline - r.current).toFixed(2)} 个百分点）`
            : `${r.current}% 是新分区，尚未登记基线`;
        // 工作流命令只在 stdout 解析（stderr 上的 `::error::` 只会变成普通错误文本，
        // 注解不会生成），故这里必须走 console.log。
        console.log(`::error::[coverage] ${r.key} ${detail}`);
      }
    }
    console.error(
      '  处理：补测试把覆盖率提回基线；确属「删掉死代码」导致的合理下降，' +
        '用 `--update-baseline` 下调并在 PR 里说明。',
    );
    process.exit(1);
  }

  const total = rows.reduce((s, r) => s + r.current, 0) / (rows.length || 1);
  console.log(
    `[coverage] 棘轮通过：${rows.length} 个分区均不低于基线（均值 ${total.toFixed(2)}%）。`,
  );
  for (const r of rows) {
    if (r.current > r.baseline) {
      console.log(`  提示：${r.key} 已升到 ${r.current}%（基线 ${r.baseline}%），可 --update-baseline 收紧。`);
    }
  }
}

function cmdUpdateBaseline() {
  const current = computePartitions(readReport());
  const previous = readBaseline();
  const prevPartitions = previous?.partitions ?? {};

  // 棘轮：只许上调。下调必须显式说明（这里是「删死代码」之外的意外退步），故拒绝。
  const regressed = Object.entries(current).filter(
    ([k, v]) => prevPartitions[k] && v.percent < prevPartitions[k].percent,
  );
  if (regressed.length) {
    console.error('[coverage] 拒绝更新基线：以下分区低于现有基线');
    for (const [k, v] of regressed) {
      console.error(`  ✗ ${k}  ${v.percent}% < ${prevPartitions[k].percent}%`);
    }
    console.error('  棘轮只升不降。确属删死代码导致，请手工编辑基线文件并在 PR 说明。');
    process.exit(1);
  }

  const payload = {
    $comment:
      '覆盖率棘轮基线（scripts/coverage-guard.mjs）。percent = 语句覆盖率，按顶层目录分区。' +
      '门禁只拦「低于基线」的改动；提升后运行 `node scripts/coverage-guard.mjs --update-baseline` 收紧。' +
      '确因删除死代码而合理下降时，手工下调本文件并在 PR 说明原因。',
    generatedBy: 'scripts/coverage-guard.mjs --update-baseline',
    partitions: current,
  };
  fs.writeFileSync(BASELINE_FILE, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  console.log('[coverage] 基线已更新：');
  for (const [k, v] of Object.entries(current)) {
    const was = prevPartitions[k]?.percent;
    console.log(`  ${k.padEnd(14)} ${was ?? '—'}% → ${v.percent}%`);
  }
}

/** 合成反例自检：证明棘轮对「退步」与「未登记新分区」都会判红。 */
function cmdSelftest() {
  const problems = [];

  // 1) 分区归类的正反例：合法路径必须落进预期分区，非产品路径必须落空。
  const routing = [
    ['src/main/index.ts', 'src/main'],
    ['src/renderer/src/App.tsx', 'src/renderer'],
    ['src/shared/planAnnotation.ts', 'src/shared'],
    ['src/shared-ui/components/DiffStat.tsx', 'src/shared-ui'],
    ['mobile/src/pages/HomePage.tsx', 'mobile/src'],
    ['scripts/dist.mjs', null],
    ['test/setup.ts', null],
  ];
  for (const [file, expect] of routing) {
    const got = PARTITIONS.find((p) => p.test(file))?.key ?? null;
    if (got !== expect) problems.push(`[selftest] 分区归类错：${file} 判为 ${got}，应为 ${expect}`);
  }

  // 2) 计算面：合成的 istanbul 报告必须算出预期百分比。
  const synthetic = {
    [path.join(ROOT, 'src/main/a.ts')]: { s: { 0: 1, 1: 1, 2: 0, 3: 0 } }, // 50%
    [path.join(ROOT, 'src/main/b.ts')]: { s: { 0: 1, 1: 1 } }, // 100%
    [path.join(ROOT, 'mobile/src/c.ts')]: { s: { 0: 0, 1: 0 } }, // 0%
    [path.join(ROOT, 'scripts/dist.mjs')]: { s: { 0: 1 } }, // 不计入
  };
  const computed = computePartitions(synthetic);
  const mainPct = computed['src/main'].percent;
  if (mainPct !== 66.67) problems.push(`[selftest] src/main 语句覆盖率算错：${mainPct}，应为 66.67`);
  if (computed['mobile/src'].percent !== 0) {
    problems.push(`[selftest] mobile/src 应为 0%，得到 ${computed['mobile/src'].percent}`);
  }
  if (computed['src/main'].files !== 2) {
    problems.push(`[selftest] src/main 文件数应为 2，得到 ${computed['src/main'].files}`);
  }

  // 3) 棘轮判定：持平/上升为 ok，下降为 regressed，新分区为 new。
  const baseline = { partitions: { 'src/main': { percent: 66.67 }, 'src/renderer': { percent: 10 } } };
  const rows = compare(computed, baseline);
  const byKey = Object.fromEntries(rows.map((r) => [r.key, r.status]));
  if (byKey['src/main'] !== 'ok') problems.push('[selftest] 持平未判 ok（棘轮会误报）');
  if (byKey['mobile/src'] !== 'new') problems.push('[selftest] 未登记分区未判 new');

  const dropped = computePartitions({
    [path.join(ROOT, 'src/main/a.ts')]: { s: { 0: 0, 1: 0 } },
  });
  const dropRows = compare(dropped, baseline);
  if (dropRows.find((r) => r.key === 'src/main')?.status !== 'regressed') {
    problems.push('[selftest] 覆盖率下降未被判 regressed（门禁是瞎的）');
  }

  if (problems.length) {
    console.error('[coverage] selftest 失败：');
    for (const p of problems) console.error('  ✗ ' + p);
    process.exit(1);
  }
  console.log(
    '[coverage] selftest 通过：分区归类 6 例、合成报告计算、棘轮判定（持平 ok / 下降 regressed / 新分区 new）均符合预期。',
  );
}

// -------------------------------------------------------------------- main

const argv = process.argv.slice(2);
try {
  if (argv.includes('--selftest')) cmdSelftest();
  else if (argv.includes('--report')) cmdReport();
  else if (argv.includes('--update-baseline')) cmdUpdateBaseline();
  else cmdCheck();
} catch (err) {
  console.error(`[coverage] ${err.message}`);
  process.exit(1);
}
