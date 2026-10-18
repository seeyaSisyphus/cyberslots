#!/usr/bin/env node
/**
 * 契约 417 静态策略门禁（只守规则与入口，不拦截运行时全量）。
 *
 * 命令：
 *   node scripts/test-policy-guard.mjs              # 校验 package.json / 契约 / 索引 / skill
 *   node scripts/test-policy-guard.mjs --selftest   # 反例自检（证明每条断言真会红）
 *
 * 背景：用户明确选择「只写规则、不做运行时硬拦」。因此本门禁**不**检查
 * `npm test` 是否被执行，只检查：
 *   1. 人工全量入口 `test:full` 存在且指向 scripts/test-full.mjs；
 *   2. `test` / `test:coverage` 仍保留给 CI / 发布脚本；
 *   3. docs/agents/process.md 的契约 417 与 AGENTS.md 索引区不漂移；
 *   4. engine-onboard skill 的「怎么跑」区块已改用 `npm run test:full`。
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INDEX_START = '<!-- agents-index:start -->';
const INDEX_END = '<!-- agents-index:end -->';

function indexRegion(agentsMd) {
  const start = agentsMd.indexOf(INDEX_START);
  const end = agentsMd.indexOf(INDEX_END);
  if (start === -1 || end === -1 || end <= start) return null;
  return agentsMd.slice(start, end);
}

function runSection(skill) {
  const start = skill.indexOf('## 怎么跑');
  if (start === -1) return '';
  const next = skill.indexOf('\n## ', start + 1);
  return next === -1 ? skill.slice(start) : skill.slice(start, next);
}

/** 提取某条契约的段落（从行首 `N.` 到下一个契约行之前），避免交叉引用/关键词在别的契约里误命中。 */
function contractSection(doc, number) {
  const marker = `${number}.`;
  const start = doc.search(new RegExp(`^${number}\\.\\s`, 'm'));
  if (start === -1) return '';
  const rest = doc.slice(start + marker.length);
  const next = rest.search(/\n\d{1,3}\.\s/);
  return next === -1 ? doc.slice(start) : doc.slice(start, start + marker.length + next);
}

/** 纯函数：返回问题列表；空数组 = 通过。 */
function checkPolicy({ pkg, processDoc, agentsMd, engineOnboardSkill }) {
  const problems = [];
  const scripts = pkg?.scripts ?? {};

  if (scripts['test:full'] !== 'node scripts/test-full.mjs') {
    problems.push('package.json 缺少 test:full → node scripts/test-full.mjs');
  }
  if (typeof scripts.test !== 'string' || !scripts.test.includes('vitest run')) {
    problems.push('package.json 的 test 必须仍是 vitest run（CI / 发布全量入口）');
  }
  if (
    typeof scripts['test:coverage'] !== 'string' ||
    !scripts['test:coverage'].includes('vitest run') ||
    !scripts['test:coverage'].includes('--coverage')
  ) {
    problems.push('package.json 的 test:coverage 必须仍是 vitest run --coverage');
  }

  const contract = contractSection(processDoc, 417);
  if (!contract) {
    problems.push('docs/agents/process.md 缺少契约 417');
  } else {
    for (const needle of ['test:full', '定向', '全量']) {
      if (!contract.includes(needle)) {
        problems.push(`docs/agents/process.md 契约 417 缺少关键词：${needle}`);
      }
    }
  }

  const typecheckWeb = scripts['typecheck:web'];
  if (typeof typecheckWeb !== 'string') {
    problems.push('package.json 缺少 typecheck:web（无法挂载策略真校验）');
  } else if (!typecheckWeb.split('&&').map((segment) => segment.trim()).includes('node scripts/test-policy-guard.mjs')) {
    problems.push('typecheck:web 未挂载真实策略校验（只挂 --selftest 等于门禁失明）');
  }

  const index = indexRegion(agentsMd);
  if (!index) {
    problems.push('AGENTS.md 缺少 agents-index 标记区');
  } else if (!index.includes('417.')) {
    problems.push('AGENTS.md 索引区缺少契约 417（运行 node scripts/agents-md.mjs sync）');
  }

  if (!runSection(engineOnboardSkill).includes('npm run test:full')) {
    problems.push('.agents/skills/engine-onboard/SKILL.md 的「怎么跑」区块未改用 npm run test:full');
  }

  return problems;
}

function readActual() {
  return {
    pkg: JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8')),
    processDoc: readFileSync(resolve(ROOT, 'docs/agents/process.md'), 'utf8'),
    agentsMd: readFileSync(resolve(ROOT, 'AGENTS.md'), 'utf8'),
    engineOnboardSkill: readFileSync(resolve(ROOT, '.agents/skills/engine-onboard/SKILL.md'), 'utf8'),
  };
}

function cmdCheck() {
  const problems = checkPolicy(readActual());
  if (problems.length > 0) {
    console.error(`[test-policy] 失败（${problems.length} 项）：`);
    for (const problem of problems) console.error(`  ✗ ${problem}`);
    process.exit(1);
  }
  console.log('[test-policy] 通过（契约 417：test:full 入口 / 文档 / skill 指引一致）');
}

function cmdSelftest() {
  const goodPkg = {
    scripts: {
      test: 'vitest run',
      'test:coverage': 'vitest run --coverage',
      'test:full': 'node scripts/test-full.mjs',
      'typecheck:web': 'tsc && node scripts/test-policy-guard.mjs && node scripts/test-policy-guard.mjs --selftest',
    },
  };
  const goodDoc = '417. 代理默认只跑定向单测，全量按需升级；test:full 是人工全量入口。';
  const goodAgents = `${INDEX_START}\n417. 代理默认只跑定向单测\n${INDEX_END}`;
  const goodSkill = '## 怎么跑\n\n```bash\nnpm run test:full # 全量\n```\n';
  const good = { pkg: goodPkg, processDoc: goodDoc, agentsMd: goodAgents, engineOnboardSkill: goodSkill };

  const problems = [];
  const expectOk = (label, files) => {
    const got = checkPolicy(files);
    if (got.length !== 0) problems.push(`${label} 应通过，实际：${got.join('；')}`);
  };
  const expectRed = (label, files, needle) => {
    const got = checkPolicy(files);
    if (!got.some((problem) => problem.includes(needle))) {
      problems.push(`${label} 应报「${needle}」，实际：${got.join('；') || '（空）'}`);
    }
  };

  expectOk('完整策略', good);
  expectRed(
    '缺 test:full',
    { ...good, pkg: { scripts: { test: 'vitest run', 'test:coverage': 'vitest run --coverage' } } },
    'test:full',
  );
  expectRed('缺契约 417', { ...good, processDoc: '416. 其它契约' }, '契约 417');
  expectRed('索引缺 417', { ...good, agentsMd: `${INDEX_START}\n416. 其它\n${INDEX_END}` }, '索引区缺少契约 417');
  expectRed('skill 未改', { ...good, engineOnboardSkill: 'npm test # 全量' }, 'npm run test:full');
  expectRed('缺关键词', { ...good, processDoc: '417. 只有全量' }, '定向');
  expectRed(
    'test 被改坏',
    {
      ...good,
      pkg: {
        scripts: {
          test: 'node scripts/test-full.mjs',
          'test:coverage': 'vitest run --coverage',
          'test:full': 'node scripts/test-full.mjs',
        },
      },
    },
    'test 必须仍是 vitest run',
  );
  expectRed(
    '关键词跨段误判',
    { ...good, processDoc: '416. 别处有全量\n417. 只有定向 test:full' },
    '契约 417 缺少关键词：全量',
  );
  expectRed(
    '交叉引用不误判',
    { ...good, processDoc: '416. 见契约 417. 这里有全量\n417. 定向 test:full' },
    '契约 417 缺少关键词：全量',
  );
  expectRed(
    '真校验未挂载',
    {
      ...good,
      pkg: {
        scripts: {
          ...goodPkg.scripts,
          'typecheck:web': 'tsc && node scripts/test-policy-guard.mjs --selftest',
        },
      },
    },
    '未挂载真实策略校验',
  );

  if (problems.length > 0) {
    console.error(`[test-policy] selftest 失败（${problems.length} 项）：`);
    for (const problem of problems) console.error(`  ✗ ${problem}`);
    process.exit(1);
  }
  console.log('[test-policy] selftest 通过：10 组分类用例（1 正例 + 9 反例）。');
}

const argv = process.argv.slice(2);
try {
  if (argv.includes('--selftest')) cmdSelftest();
  else cmdCheck();
} catch (err) {
  console.error(`[test-policy] 运行失败：${err.message}`);
  process.exit(1);
}
