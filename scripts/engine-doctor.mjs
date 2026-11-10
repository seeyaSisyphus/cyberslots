#!/usr/bin/env node
/**
 * engine-doctor — 引擎候选版本隔离体检：录制 → 结构差异 → 报告。
 *
 * 场景：本机某个引擎 CLI 升级（或在隔离目录装了候选版本）时，先用本命令把
 * 6 个最小剧本录成真实 wire，与已入库基线逐字段比对结构差异，输出一份可审阅的
 * 报告。**不升级正式 CLI、不覆盖 `test/snapshots`**；候选版本通过 `--candidate`
 * 的 bin 目录前置 PATH 生效（隔离安装），或直接用当前 PATH。
 *
 * 用法：
 *   npm run engine:doctor -- --engine kimi
 *   node scripts/engine-doctor.mjs --engine omp --candidate /opt/omp-candidate/bin
 *   node scripts/engine-doctor.mjs --engine kimi --scenarios basic-turn,approval --json
 *   node scripts/engine-doctor.mjs --selftest
 *
 * 退出码：0 = 全部场景录制成功；1 = 有场景失败或（--fail-on-verdict）存在
 * BLOCKING / INCONCLUSIVE 差异；
 * 2 = 参数/环境错误。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { buildReport, formatMarkdown } from './engine-wire-diff.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const RECORDER = join(ROOT, 'scripts', 'engine-wire-recorder.mjs');
const SNAPSHOTS = join(ROOT, 'test', 'snapshots');

export const DOCTOR_ENGINES = Object.freeze(['dsh', 'kimi', 'omp']);
export const DOCTOR_SCENARIOS = Object.freeze([
  'basic-turn',
  'edit',
  'question',
  'cancel',
  'approval',
  'subagent',
]);

export function parseArgs(argv) {
  const args = {
    engine: undefined,
    candidate: undefined,
    scenarios: [...DOCTOR_SCENARIOS],
    out: undefined,
    engineVersion: undefined,
    timeoutSec: 600,
    json: false,
    failOnVerdict: false,
    selftest: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--engine') args.engine = argv[++i];
    else if (flag === '--candidate') args.candidate = argv[++i];
    else if (flag === '--scenarios') {
      const value = argv[++i];
      if (value === undefined) throw new Error('--scenarios 缺少值');
      args.scenarios = value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean);
    } else if (flag === '--out') args.out = argv[++i];
    else if (flag === '--engine-version') args.engineVersion = argv[++i];
    else if (flag === '--timeout') {
      const value = Number(argv[++i]);
      if (!Number.isFinite(value) || value <= 0) throw new Error('--timeout 必须是正数（秒）');
      args.timeoutSec = value;
    } else if (flag === '--json') args.json = true;
    else if (flag === '--fail-on-verdict') args.failOnVerdict = true;
    else if (flag === '--selftest') args.selftest = true;
    else if (flag === '--help' || flag === '-h') args.help = true;
    else throw new Error(`未知参数：${flag}`);
  }
  if (args.engine !== undefined && !DOCTOR_ENGINES.includes(args.engine)) {
    throw new Error(`--engine 只能是 ${DOCTOR_ENGINES.join('|')}`);
  }
  const badScenario = args.scenarios.find((scenario) => !DOCTOR_SCENARIOS.includes(scenario));
  if (badScenario !== undefined) {
    throw new Error(`未知场景：${badScenario}（可选 ${DOCTOR_SCENARIOS.join('|')}）`);
  }
  return args;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

function tail(text, max = 1200) {
  const value = String(text ?? '').trim();
  return value.length <= max ? value : `…${value.slice(-max)}`;
}

export function runDoctor(args, io = {}) {
  const log = io.log ?? ((line) => console.log(line));
  const spawn = io.spawnSync ?? spawnSync;
  const engine = args.engine;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = resolve(args.out ?? join(ROOT, '.dev', 'engine-doctor', `${engine}-${stamp}`));
  mkdirSync(outDir, { recursive: true });

  const env = { ...process.env };
  if (args.candidate !== undefined) {
    const candidate = resolve(args.candidate);
    if (!existsSync(candidate) || !statSync(candidate).isDirectory()) {
      throw new Error(`--candidate 必须是存在的 bin 目录：${args.candidate}`);
    }
    env.PATH = `${candidate}${delimiter}${env.PATH ?? ''}`;
  }

  const scenarios = [];
  for (const scenario of args.scenarios) {
    const output = join(outDir, scenario);
    const baseline = join(SNAPSHOTS, engine, scenario);
    log(`[doctor] ${engine}/${scenario}: 录制中…（真实引擎调用，会产生 token 用量）`);
    const result = spawn(
      process.execPath,
      [
        RECORDER,
        '--engine',
        engine,
        '--scenario',
        scenario,
        '--output',
        output,
        ...(args.engineVersion === undefined ? [] : ['--engine-version', args.engineVersion]),
      ],
      { cwd: ROOT, env, encoding: 'utf8', timeout: args.timeoutSec * 1000, stdio: 'pipe' },
    );
    const status = result.status === 0 ? 'recorded' : 'failed';
    const meta = status === 'recorded' ? readJson(join(output, 'snapshot.json')) : undefined;
    let diff;
    if (status === 'recorded' && existsSync(join(baseline, 'wire.jsonl'))) {
      try {
        diff = buildReport(baseline, output);
      } catch (err) {
        diff = { error: err instanceof Error ? err.message : String(err) };
      }
    }
    scenarios.push({
      scenario,
      status,
      output,
      baseline: existsSync(join(baseline, 'snapshot.json')) ? baseline : undefined,
      engineVersion: meta?.engineVersion,
      protocolGen: meta?.protocolGen,
      diff,
      ...(status === 'failed'
        ? { stderr: tail(result.stderr), stdout: tail(result.stdout) }
        : {}),
    });
    log(
      `[doctor] ${engine}/${scenario}: ${status}${
        diff !== undefined && diff.frames !== undefined ? `（结构差异 ${diff.frames.length} 个 label）` : ''
      }`,
    );
  }

  const report = {
    engine,
    candidate: args.candidate === undefined ? undefined : resolve(args.candidate),
    generatedAt: new Date().toISOString(),
    outDir,
    ok: scenarios.every((item) => item.status === 'recorded'),
    diffChanged: scenarios.some((item) => (item.diff?.frames?.length ?? 0) > 0),
    // 只有 BLOCKING / INCONCLUSIVE 才阻断；REVIEW（仅值/疑似搬家）留人工审阅。
    diffBlocking: scenarios.some(
      (item) => item.diff?.verdict === 'BLOCKING' || item.diff?.verdict === 'INCONCLUSIVE',
    ),
    scenarios,
  };
  writeFileSync(join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(join(outDir, 'report.md'), `${formatDoctorMarkdown(report)}\n`);
  return report;
}

export function formatDoctorMarkdown(report) {
  const lines = [
    `# 引擎候选版本体检 — ${report.engine}`,
    '',
    `- 候选目录：${report.candidate ?? '(当前 PATH)'}`,
    `- 产物：\`${report.outDir}\``,
    `- 生成时间：${report.generatedAt}`,
    `- 结论：${report.ok ? '全部场景录制成功' : '存在录制失败场景'}；${
      report.diffChanged ? '存在结构差异，需人工审阅' : '无结构差异'
    }`,
    '',
    '| 场景 | 状态 | 引擎版本 | 协议代际 | 新增 | 删除 | 类型变化 | 疑似搬家 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const item of report.scenarios) {
    const summary = item.diff?.summary;
    lines.push(
      `| ${item.scenario} | ${item.status} | ${item.engineVersion ?? '-'} | ${item.protocolGen ?? '-'} | ${
        summary?.added ?? '-'
      } | ${summary?.removed ?? '-'} | ${summary?.['type-changed'] ?? '-'} | ${summary?.moved ?? '-'} |`,
    );
  }
  for (const item of report.scenarios) {
    if (item.diff?.frames?.length > 0) {
      lines.push('', `## ${item.scenario} 结构差异`, '', formatMarkdown(item.diff));
    }
    if (item.status === 'failed') {
      lines.push('', `## ${item.scenario} 失败`, '', '```', item.stderr ?? '(no stderr)', '```');
    }
  }
  lines.push(
    '',
    '## 下一步',
    '',
    '1. 审阅上面的结构差异：新增字段是否要接、删除/搬家的字段是否会让适配器失明。',
    '2. 差异可接受 → 把版本写进 `src/shared/engineCertification.ts` 的认证清单。',
    '3. 再点一键升级（未认证版本会被 `uncertified` 闸拒绝）。',
  );
  return lines.join('\n');
}

function selftest() {
  const assert = (condition, message) => {
    if (!condition) throw new Error(message);
  };
  const parsed = parseArgs(['--engine', 'kimi', '--scenarios', 'basic-turn,approval', '--json']);
  assert(parsed.engine === 'kimi', 'engine 解析失败');
  assert(parsed.scenarios.join(',') === 'basic-turn,approval', 'scenarios 解析失败');
  assert(parsed.json === true, 'json 解析失败');
  let bad = false;
  try {
    parseArgs(['--engine', 'nope']);
  } catch {
    bad = true;
  }
  assert(bad, '非法 engine 必须拒绝');
  bad = false;
  try {
    parseArgs(['--engine', 'kimi', '--scenarios', 'nope']);
  } catch {
    bad = true;
  }
  assert(bad, '非法 scenario 必须拒绝');

  const markdown = formatDoctorMarkdown({
    engine: 'kimi',
    candidate: '/opt/kimi/bin',
    generatedAt: '2026-01-01T00:00:00.000Z',
    outDir: '/tmp/doctor',
    ok: false,
    diffChanged: true,
    scenarios: [
      {
        scenario: 'basic-turn',
        status: 'recorded',
        engineVersion: '2.6.0',
        protocolGen: 'kimi.kap.wire.v2',
        diff: { summary: { added: 1, removed: 0, 'type-changed': 0, moved: 0 }, frames: [{ label: 'x', changes: [] }] },
      },
      { scenario: 'edit', status: 'failed', stderr: 'boom' },
    ],
  });
  assert(markdown.includes('存在录制失败场景'), '失败结论未体现');
  assert(markdown.includes('2.6.0'), '版本未体现');
  assert(markdown.includes('编辑') === false, '不应出现未定义场景');

  // 引擎清单 / 场景清单存在性守卫：doctor 能体检的引擎必须与认证清单一致，
  // 声明的每个场景都必须在对应引擎的录制目录里真实存在 —— 否则「体检通过」
  // 可能只是 doctor 自己没有覆盖到某个已认证引擎/场景（静默漏检）。
  const certSource = readFileSync(join(ROOT, 'src/shared/engineCertification.ts'), 'utf8');
  const certified = [...certSource.matchAll(/^\s{2}([a-z]+):\s*\[/gmu)].map((match) => match[1]);
  assert(certified.length > 0, '认证清单解析为空（doctor 引擎清单无从核对）');
  // 双向相等：认证引擎必须都能被体检；doctor 能体检的引擎也必须都已进入认证清单
  // （否则「doctor 通过」只是一个不在认证体系里的孤立结论）。
  for (const engine of certified) {
    assert(DOCTOR_ENGINES.includes(engine), `认证引擎 ${engine} 不在 doctor 引擎清单里`);
  }
  for (const engine of DOCTOR_ENGINES) {
    assert(certified.includes(engine), `doctor 引擎 ${engine} 不在认证清单里`);
  }
  for (const engine of DOCTOR_ENGINES) {
    for (const scenario of DOCTOR_SCENARIOS) {
      assert(
        existsSync(join(SNAPSHOTS, engine, scenario, 'snapshot.json')),
        `doctor 场景缺少基线夹具：${engine}/${scenario}`,
      );
    }
  }

  // 浅跑 runDoctor（注入 fake spawn，不触发真实 CLI）：只验证「录制→报告」管线
  // 能跑通并落盘，参数/渲染以外的接线错误（路径、写盘、报告结构）当场能红。
  const tempDir = mkdtempSync(join(tmpdir(), 'cs-engine-doctor-selftest-'));
  try {
    const fakeSpawn = (_command, argv) => {
      const output = argv[argv.indexOf('--output') + 1];
      mkdirSync(output, { recursive: true });
      writeFileSync(
        join(output, 'snapshot.json'),
        `${JSON.stringify({ engineVersion: '0.0.0-selftest', protocolGen: 'selftest.v1' })}\n`,
      );
      writeFileSync(join(output, 'wire.jsonl'), '');
      return { status: 0, stdout: '', stderr: '' };
    };
    const report = runDoctor(
      { engine: 'kimi', scenarios: ['basic-turn'], out: tempDir, timeoutSec: 1 },
      { spawnSync: fakeSpawn, log: () => {} },
    );
    assert(report.ok === true, '浅跑 runDoctor：fake spawn 成功时报告应为 ok');
    assert(report.scenarios.length === 1, '浅跑 runDoctor：场景数不符');
    assert(report.scenarios[0].engineVersion === '0.0.0-selftest', '浅跑 runDoctor：未读取录制元数据');
    // 结构差异必须真的进报告：空 wire.jsonl 对已有基线必然有差异；若 diffChanged
    // 恒 false，doctor 的「审阅差异」步骤就是摆设。
    assert(report.scenarios[0].diff !== undefined, '浅跑 runDoctor：未生成结构差异');
    assert(
      Array.isArray(report.scenarios[0].diff?.frames) && report.scenarios[0].diff.frames.length > 0,
      '浅跑 runDoctor：结构差异为空（基线对比未生效）',
    );
    assert(report.diffChanged === true, '浅跑 runDoctor：diffChanged 未置 true');
    const shallowMarkdown = formatDoctorMarkdown(report);
    assert(
      shallowMarkdown.includes('basic-turn 结构差异'),
      '浅跑 runDoctor：markdown 未包含结构差异章节',
    );
    assert(
      readFileSync(join(tempDir, 'report.md'), 'utf8').includes('basic-turn 结构差异'),
      '浅跑 runDoctor：落盘 report.md 未包含结构差异章节',
    );
    assert(existsSync(join(tempDir, 'report.json')), '浅跑 runDoctor：report.json 未落盘');
    assert(existsSync(join(tempDir, 'report.md')), '浅跑 runDoctor：report.md 未落盘');
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  console.log('engine-doctor selftest：全部通过');
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`engine-doctor: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  if (args.selftest) {
    try {
      selftest();
      return;
    } catch (err) {
      console.error(`engine-doctor selftest 失败：${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  }
  if (args.help || args.engine === undefined) {
    console.log(
      `用法：node scripts/engine-doctor.mjs --engine dsh|kimi|omp [--candidate <bin目录>] ` +
        `[--scenarios ${DOCTOR_SCENARIOS.join(',')}] [--out <dir>] [--engine-version <v>] ` +
        `[--timeout 600] [--json] [--fail-on-verdict]\n` +
        `      node scripts/engine-doctor.mjs --selftest`,
    );
    process.exit(args.help ? 0 : 2);
  }
  let report;
  try {
    report = runDoctor(args);
  } catch (err) {
    console.error(`engine-doctor: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(2);
  }
  console.log(args.json ? JSON.stringify(report, null, 2) : formatDoctorMarkdown(report));
  const failed = !report.ok;
  const blocked = args.failOnVerdict && report.diffBlocking;
  process.exit(failed || blocked ? 1 : 0);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  main();
}
