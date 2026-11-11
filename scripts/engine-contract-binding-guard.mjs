#!/usr/bin/env node
/**
 * engine-contract-binding-guard — G7「新契约必须挂 G1 不变量 / G2 场景」的可执行门禁。
 *
 * 背景：`docs/agents/engine.md` 是散文契约库（112 条 / ~139KB）。散文本身**没有真值**，
 * 引擎升级时最容易发生的事是：有人再写一条「某某必须…」的散文，但既没有不变量规则、
 * 也没有回放场景去验证它 —— 于是契约越写越多，机器却一条都执行不了。
 *
 * 本门禁的判据（每条契约至少满足其一才算「有真值绑定」）：
 *   1. 正文提到 `turnInvariantLedger` 的**不变量码**（如 `tool.structure-lost`）；
 *   2. 正文提到 G2 场景名（录制器 `SCENARIO_DEFINITIONS` 的键，如 `question-multi`）；
 *   3. 该编号在 `scripts/contract-verify.json` 里登记了可执行校验文件。
 *
 * 存量债务按基线冻结（`scripts/engine-contract-binding-baseline.json`），**只减不增**：
 *   · 新增一条既无绑定、又不在基线的契约 → 红；
 *   · 基线里的契约后来补上绑定 → 绿，并提示可收紧基线；
 *   · `--update-baseline` 只允许把「当前仍未绑定」且「原本就在基线」的编号写回（不许新增）。
 *
 * 用法：
 *   node scripts/engine-contract-binding-guard.mjs [--report] [--json]
 *   node scripts/engine-contract-binding-guard.mjs --update-baseline [--reason <text>]
 *   node scripts/engine-contract-binding-guard.mjs --selftest
 *
 * 退出码：0 通过 / 1 违规 / 2 用法或环境错误。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const ENGINE_DOC = join(ROOT, 'docs', 'agents', 'engine.md');
const LEDGER_SRC = join(ROOT, 'src', 'main', 'engine', 'turnInvariantLedger.ts');
const RECORDER_SRC = join(ROOT, 'scripts', 'engine-wire-recorder.mjs');
const VERIFY_JSON = join(ROOT, 'scripts', 'contract-verify.json');
const BASELINE_FILE = join(ROOT, 'scripts', 'engine-contract-binding-baseline.json');

/** 解析契约段落：`^<n>. **标题**` 到下一契约/下一个二级标题之间的正文。 */
export function parseContracts(markdown) {
  const lines = markdown.split(/\r?\n/);
  const contracts = [];
  let current = undefined;
  for (const line of lines) {
    const heading = /^(\d+)\. \*\*(.+?)\*\*/.exec(line);
    if (heading) {
      if (current) contracts.push(current);
      current = { id: heading[1], title: heading[2], body: line };
      continue;
    }
    if (current) {
      if (/^##\s/.test(line)) {
        contracts.push(current);
        current = undefined;
        continue;
      }
      current.body += `\n${line}`;
    }
  }
  if (current) contracts.push(current);
  return contracts;
}

/** 不变量码：取自 ledger 的处置表键（`'turn.ended.stale': 'runtime'`）。 */
export function invariantCodes(source) {
  return [...new Set([...source.matchAll(/'([a-z]+\.[a-z0-9.-]+)'\s*:\s*'(?:runtime|ci-only)'/g)].map((m) => m[1]))];
}

/** G2 场景名：取自录制器的 SCENARIO_DEFINITIONS 键。 */
export function scenarioNames(source) {
  const block = /export const SCENARIO_DEFINITIONS = Object\.freeze\(\{([\s\S]*?)\n\}\);/.exec(source);
  if (!block) return [];
  return [...block[1].matchAll(/^ {2}'?([a-z][a-z-]*)'?: Object\.freeze\(/gm)].map((m) => m[1]);
}

/** 契约是否「有真值可指」。 */
export function contractBinding(contract, { codes, scenarios, verifiedIds }) {
  const reasons = [];
  for (const code of codes) {
    if (contract.body.includes(code)) reasons.push(`invariant:${code}`);
  }
  for (const scenario of scenarios) {
    // **必须带场景标记**才算绑定：裸词不算 —— `steer` / `plan` / `edit` / `shell` 在散文里
    // 是常见普通词（例：契约 465 写「prompt / steer 协议」并不指向 G2 场景）。
    // 认的形式：`场景 <name>` / `<name> 场景` / `scenario <name>` / `G2 … <name>`。
    const name = scenario.replace(/-/g, '\\-');
    const marked = new RegExp(
      `(?:场景|scenario|G2)[^\\n。；;]{0,24}${name}|${name}[^\\n。；;]{0,8}(?:场景|scenario)`,
      'i',
    );
    if (marked.test(contract.body)) reasons.push(`scenario:${scenario}`);
  }
  if (verifiedIds.has(contract.id)) reasons.push('contract-verify');
  return reasons;
}

/** 纯判定：返回 { violations, boundNow, staleBaseline }。 */
export function evaluateContracts({ contracts, codes, scenarios, verifiedIds, baseline }) {
  const baseSet = new Set(baseline);
  const violations = [];
  const boundNow = [];
  const unbound = [];
  for (const contract of contracts) {
    const reasons = contractBinding(contract, { codes, scenarios, verifiedIds });
    if (reasons.length > 0) {
      boundNow.push({ id: contract.id, reasons });
      continue;
    }
    unbound.push(contract.id);
    if (!baseSet.has(contract.id)) {
      violations.push(
        `契约 ${contract.id}（${contract.title}）没有真值绑定：正文既没提到不变量码、也没提到 G2 场景，且未在 contract-verify.json 登记可执行校验`,
      );
    }
  }
  const staleBaseline = [...baseSet].filter((id) => !unbound.includes(id));
  return { violations, boundNow, unbound, staleBaseline };
}

function readBaseline() {
  if (!existsSync(BASELINE_FILE)) return [];
  const parsed = JSON.parse(readFileSync(BASELINE_FILE, 'utf8'));
  return Array.isArray(parsed.unbound) ? parsed.unbound.map(String) : [];
}

function loadInputs() {
  const markdown = readFileSync(ENGINE_DOC, 'utf8');
  const codes = invariantCodes(readFileSync(LEDGER_SRC, 'utf8'));
  const scenarios = scenarioNames(readFileSync(RECORDER_SRC, 'utf8'));
  const verify = JSON.parse(readFileSync(VERIFY_JSON, 'utf8'));
  const verifiedIds = new Set(Object.keys(verify.contracts ?? {}).map(String));
  return { markdown, codes, scenarios, verifiedIds };
}

function selftest() {
  const codes = ['turn.ended.stale', 'tool.structure-lost'];
  const scenarios = ['shell', 'shell-error', 'question-multi'];
  const verifiedIds = new Set(['7']);
  const contracts = [
    { id: '1', title: 'A', body: '1. **A**：出现 turn.ended.stale 时必须记账' },
    { id: '2', title: 'B', body: '2. **B**：`shell-error` 场景必须断言失败卡' },
    { id: '3', title: 'C', body: '3. **C**：纯散文，没有任何真值可指' },
    { id: '7', title: 'D', body: '7. **D**：只在 contract-verify 登记' },
  ];
  const checks = [];
  const check = (label, fn) => {
    try {
      fn();
      checks.push(`[PASS] ${label}`);
    } catch (err) {
      checks.push(`[FAIL] ${label}：${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const assert = (ok, message) => {
    if (!ok) throw new Error(message);
  };

  check('解析：契约段落按编号切分，正文归到所属契约', () => {
    const parsed = parseContracts(
      ['1. **甲**：正文A', '续行A', '2. **乙**：正文B', '## 其它', '散文'].join('\n'),
    );
    assert(parsed.length === 2, `应解析出 2 条，实际 ${parsed.length}`);
    assert(parsed[0].body.includes('续行A'), '续行没有归到甲');
    assert(!parsed[1].body.includes('散文'), '二级标题后的内容不应归到乙');
  });

  check('绑定：不变量码 / 场景名 / contract-verify 三种证据都算数', () => {
    const { violations } = evaluateContracts({
      contracts: contracts.filter((c) => c.id !== '3'),
      codes,
      scenarios,
      verifiedIds,
      baseline: [],
    });
    assert(violations.length === 0, `不应有违规，实际：${violations.join('；')}`);
  });

  check('违规：纯散文且不在基线 → 红', () => {
    const { violations } = evaluateContracts({ contracts, codes, scenarios, verifiedIds, baseline: [] });
    assert(violations.length === 1 && violations[0].includes('契约 3'), `应只有契约 3 红，实际 ${violations.length}`);
  });

  check('基线：存量未绑定被冻结（不红），但基线外的未绑定必须红', () => {
    const withNew = [...contracts, { id: '9', title: 'E', body: '9. **E**：又一条纯散文' }];
    const { violations, staleBaseline } = evaluateContracts({
      contracts: withNew,
      codes,
      scenarios,
      verifiedIds,
      baseline: ['3'],
    });
    assert(violations.length === 1 && violations[0].includes('契约 9'), '基线外新散文必须红');
    assert(staleBaseline.length === 0, '基线里没有已绑定的编号，不应有可收紧项');
  });

  check('基线收紧提示：基线编号后来补了绑定 → 报可收紧', () => {
    const { staleBaseline } = evaluateContracts({
      contracts: contracts.filter((c) => c.id !== '3'),
      codes,
      scenarios,
      verifiedIds,
      baseline: ['3'],
    });
    assert(staleBaseline.includes('3'), '已绑定的基线编号应进入可收紧清单');
  });

  check('场景名按词边界匹配：`shell` 不得把 `shell-error` 当自己的绑定', () => {
    const only = [{ id: '20', title: 'F', body: '20. **F**：只说 shell-error' }];
    const reasons = contractBinding(only[0], { codes: [], scenarios: ['shell'], verifiedIds: new Set() });
    assert(reasons.length === 0, '`shell` 不应命中 `shell-error`');
  });

  check('裸词不算场景绑定：必须带「场景 / scenario / G2」标记', () => {
    const bare = [
      { id: '21', title: 'G', body: '21. **G**：`prompt` / `steer` 协议没有文件块时降级为注记' },
    ];
    const bareReasons = contractBinding(bare[0], {
      codes: [],
      scenarios: ['steer'],
      verifiedIds: new Set(),
    });
    assert(bareReasons.length === 0, '裸词 steer 不应算 G2 绑定');

    const marked = [{ id: '22', title: 'H', body: '22. **H**：场景 `steer` 必须断言注入被受理' }];
    const markedReasons = contractBinding(marked[0], {
      codes: [],
      scenarios: ['steer'],
      verifiedIds: new Set(),
    });
    assert(markedReasons.some((reason) => reason === 'scenario:steer'), '带标记的 steer 应算绑定');
  });

  const failed = checks.filter((line) => line.startsWith('[FAIL]'));
  for (const line of checks) console.log(line);
  console.log(`\n结果：${checks.length - failed.length} passed, ${failed.length} failed`);
  return failed.length === 0;
}

function main(argv) {
  if (argv.includes('--selftest')) {
    return selftest() ? 0 : 1;
  }
  const { markdown, codes, scenarios, verifiedIds } = loadInputs();
  const contracts = parseContracts(markdown);
  if (contracts.length === 0) {
    console.error('[engine-contract-binding] 解析不到任何契约（docs/agents/engine.md 格式变了？）');
    return 2;
  }
  const baseline = readBaseline();

  if (argv.includes('--reseal-baseline')) {
    // 只在「判定规则本身变了」时使用（例：场景名从裸词改成必须带标记）。
    // 必须有理由；写盘后基线仍只能被 --update-baseline 收紧。
    const reasonIndex = argv.indexOf('--reason');
    const reason = reasonIndex >= 0 ? argv[reasonIndex + 1] : undefined;
    if (reason === undefined || reason.trim().length === 0) {
      console.error('[engine-contract-binding] --reseal-baseline 必须带 --reason <规则变更说明>');
      return 2;
    }
    const { unbound } = evaluateContracts({ contracts, codes, scenarios, verifiedIds, baseline: [] });
    writeFileSync(
      BASELINE_FILE,
      `${JSON.stringify(
        {
          note:
            'G7 存量债务（重新封印）：判定规则变更后按新规则重算的未绑定集合。' +
            '基线只减不增；补上绑定后跑 --update-baseline 收紧。',
          resealedAt: new Date().toISOString().slice(0, 10),
          resealReason: reason,
          unbound: [...unbound].sort((a, b) => Number(a) - Number(b)),
        },
        null,
        2,
      )}\n`,
    );
    console.log(`[engine-contract-binding] 已重新封印基线（${unbound.length} 条未绑定；理由：${reason}）`);
    return 0;
  }
  if (argv.includes('--seed-baseline')) {
    // 只允许「首次」落基线：已有基线时一律走 --update-baseline（只许收紧），
    // 否则任何人都能靠「重建基线」把新欠债藏进去。
    if (existsSync(BASELINE_FILE)) {
      console.error(
        '[engine-contract-binding] 已存在基线：--seed-baseline 只用于首次冻结，之后请用 --update-baseline（只减不增）',
      );
      return 1;
    }
    const { unbound } = evaluateContracts({ contracts, codes, scenarios, verifiedIds, baseline: [] });
    writeFileSync(
      BASELINE_FILE,
      `${JSON.stringify(
        {
          note:
            'G7 存量债务（首次冻结）：这些引擎契约正文既没有不变量码、也没有 G2 场景、也不在 contract-verify 里。' +
            '基线只减不增；补上绑定后跑 --update-baseline 收紧。',
          seededAt: new Date().toISOString().slice(0, 10),
          unbound: [...unbound].sort((a, b) => Number(a) - Number(b)),
        },
        null,
        2,
      )}\n`,
    );
    console.log(`[engine-contract-binding] 已首次冻结基线（${unbound.length} 条未绑定）`);
    return 0;
  }
  if (argv.includes('--update-baseline')) {
    const { unbound } = evaluateContracts({ contracts, codes, scenarios, verifiedIds, baseline });
    const baseSet = new Set(baseline);
    const grew = unbound.filter((id) => !baseSet.has(id));
    if (grew.length > 0) {
      console.error(
        `[engine-contract-binding] 拒绝写盘：这些编号既没有绑定也不在旧基线里，基线只许收紧不许新增\n  ${grew.join(', ')}`,
      );
      return 1;
    }
    const reasonIndex = argv.indexOf('--reason');
    const reason = reasonIndex >= 0 ? argv[reasonIndex + 1] : '(未写理由)';
    writeFileSync(
      BASELINE_FILE,
      `${JSON.stringify(
        {
          note:
            'G7 存量债务：这些引擎契约正文既没有不变量码、也没有 G2 场景、也不在 contract-verify 里；' +
            '基线只减不增（新契约必须挂 G1/G2）。收紧方式：补绑定后跑 --update-baseline。',
          updatedAt: new Date().toISOString().slice(0, 10),
          unbound: [...unbound].sort((a, b) => Number(a) - Number(b)),
        },
        null,
        2,
      )}\n`,
    );
    console.log(`[engine-contract-binding] 已写入基线（${unbound.length} 条未绑定，理由：${reason}）`);
    return 0;
  }

  const { violations, boundNow, unbound, staleBaseline } = evaluateContracts({
    contracts,
    codes,
    scenarios,
    verifiedIds,
    baseline,
  });
  const asJson = argv.includes('--json');
  if (asJson) {
    console.log(
      JSON.stringify(
        { contracts: contracts.length, bound: boundNow.length, unbound: unbound.length, violations, staleBaseline },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `[engine-contract-binding] 契约 ${contracts.length} 条：有真值绑定 ${boundNow.length} / 未绑定 ${unbound.length}（基线冻结 ${baseline.length}）`,
    );
    for (const violation of violations) console.log(`  ✗ ${violation}`);
    if (staleBaseline.length > 0) {
      console.log(
        `  · 可收紧基线：${staleBaseline.join(', ')} 已有绑定，运行 --update-baseline 把它们从基线删掉`,
      );
    }
    if (violations.length === 0) console.log('  ✓ 没有「无真值绑定」的新契约');
  }
  return violations.length === 0 ? 0 : 1;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`[engine-contract-binding] ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 2;
  }
}
