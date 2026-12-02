#!/usr/bin/env node
/**
 * contract-verify — 契约 → 可执行校验的绑定门禁（棘轮）。
 *
 * 为什么要有它：docs/agents/*.md 里约 450 条编号契约，agents-md 门禁只保证「编号唯一 / 索引不漂移 /
 * 引用可解析」，不回答「这条契约由哪个测试或门禁守着」。抽样 40 条里 55% 是行为不变量，
 * 多数没有任何机器校验 —— 这类契约只是散文，AI 读不完（约 560KB）也守不住，事故后只能再追加一条。
 * 本门禁让「新契约必须带绑定」成为硬规则，存量不动（进基线），逐步消化。
 *
 * 「已绑定」的判据（任一即可）：
 *   1. 强绑定：scripts/contract-verify.json 里有该契约条目，其 `verify` 列表（测试文件 / 脚本路径）逐项存在；
 *   2. 弱绑定：某个测试文件（*.test.ts(x) / test/**）或门禁脚本（scripts/*.mjs）的文本里出现「契约 N」。
 *   弱绑定只证明「有人在测试里点名过它」，**不证明覆盖了它的全部语义**（显式盲区）；
 *   要升级为强绑定就往 contract-verify.json 登记 verify 清单与 owner 范围。
 *
 * 门禁行为：
 *   - manifest 里任何 verify 路径不存在 → 红（防绑定腐烂）；manifest 引用不存在的契约 id → 红；
 *   - 契约 id 不在「存量未绑定基线」且当前未绑定 → 红（新契约必须带绑定）；
 *   - 基线里的 id 已被绑定 → 提示可收紧（--update-baseline 落账）。
 *
 * 命令：
 *   node scripts/contract-verify.mjs                      门禁
 *   node scripts/contract-verify.mjs --report             覆盖率与未绑定清单（只读）
 *   node scripts/contract-verify.mjs --update-baseline --reason <理由> [--accept-regression]
 *   node scripts/contract-verify.mjs --selftest
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const MANIFEST = 'scripts/contract-verify.json';
const BASELINE = 'scripts/contract-verify-baseline.json';
const CONTRACT_LINE_RE = /^(\d+)\. \*\*(.+?)\*\*/;
const REF_RE = /契约\s?(\d{1,3})/g;
const KINDS = new Set(['invariant', 'visual', 'process']);

function listFiles(root, rel, accept, out = []) {
  let entries;
  try {
    entries = readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.isSymbolicLink()) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      if (['node_modules', 'dist', 'out', '.git', 'coverage'].includes(e.name)) continue;
      listFiles(root, r, accept, out);
    } else if (accept(r)) out.push(r);
  }
  return out;
}

/** 契约表：id → { domain, title }。 */
export function parseContracts(root = ROOT) {
  const dir = path.join(root, 'docs/agents');
  const map = new Map();
  if (!existsSync(dir)) return map;
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.md'))) {
    for (const line of readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      const m = CONTRACT_LINE_RE.exec(line);
      if (m) map.set(Number(m[1]), { domain: f.replace(/\.md$/, ''), title: m[2] });
    }
  }
  return map;
}

/** 弱绑定：测试文件 / 门禁脚本里被点名的契约 id → 点名文件数。 */
export function weakMentions(root = ROOT) {
  const isTest = (r) => /\.(test|spec)\.(ts|tsx|mts)$/.test(r) || r.startsWith('test/');
  const files = [
    ...listFiles(root, 'src', (r) => isTest(r) && /\.(ts|tsx|mts)$/.test(r)),
    ...listFiles(root, 'mobile/src', (r) => isTest(r) && /\.(ts|tsx|mts)$/.test(r)),
    ...listFiles(root, 'test', (r) => /\.(ts|tsx|mts)$/.test(r)),
    ...listFiles(root, 'scripts', (r) => /\.mjs$/.test(r) && !r.startsWith('scripts/contract-verify')),
  ];
  const hits = new Map();
  for (const f of new Set(files)) {
    const seen = new Set();
    for (const m of readFileSync(path.join(root, f), 'utf8').matchAll(REF_RE)) seen.add(Number(m[1]));
    for (const id of seen) hits.set(id, (hits.get(id) ?? 0) + 1);
  }
  return hits;
}

/** 检查 JSON 文本任意对象层级是否存在重复键（防 3-way merge 后 `JSON.parse` 静默后键覆盖前键）。 */
export function findDuplicateJsonKeys(text) {
  const errs = [];
  const stack = [];
  let i = 0;
  let expectingKey = false;
  const readString = () => {
    const start = i++;
    while (i < text.length) {
      const ch = text[i++];
      if (ch === '\\') {
        if (i < text.length) i++;
      } else if (ch === '"') {
        const raw = text.slice(start, i);
        try {
          return JSON.parse(raw);
        } catch {
          return text.slice(start + 1, i - 1);
        }
      }
    }
    return text.slice(start + 1);
  };
  while (i < text.length) {
    const ch = text[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i++;
      continue;
    }
    if (ch === '"') {
      const str = readString();
      let j = i;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (expectingKey && text[j] === ':') {
        const frame = stack[stack.length - 1];
        if (frame && frame.type === 'object') {
          if (frame.keys.has(str)) errs.push(`manifest JSON 存在重复键「${str}」`);
          frame.keys.add(str);
        }
        expectingKey = false;
      }
      continue;
    }
    i++;
    if (ch === '{') {
      stack.push({ type: 'object', keys: new Set() });
      expectingKey = true;
    } else if (ch === '[') {
      stack.push({ type: 'array' });
      expectingKey = false;
    } else if (ch === '}' || ch === ']') {
      stack.pop();
      expectingKey = false;
    } else if (ch === ',') {
      expectingKey = stack[stack.length - 1]?.type === 'object';
    } else if (ch === ':') {
      expectingKey = false;
    }
  }
  return errs;
}

export function loadManifest(root = ROOT) {
  const f = path.join(root, MANIFEST);
  if (!existsSync(f)) return { contracts: {} };
  const raw = readFileSync(f, 'utf8');
  return JSON.parse(raw);
}

export function loadManifestWithDuplicateErrors(root = ROOT) {
  const f = path.join(root, MANIFEST);
  if (!existsSync(f)) return { manifest: { contracts: {} }, duplicateErrors: [] };
  const raw = readFileSync(f, 'utf8');
  return {
    manifest: JSON.parse(raw),
    duplicateErrors: findDuplicateJsonKeys(raw),
  };
}

/** 纯函数：校验 manifest，返回错误列表。 */
export function validateManifest(manifest, contracts, exists) {
  const errs = [];
  for (const [id, e] of Object.entries(manifest.contracts ?? {})) {
    if (!contracts.has(Number(id))) errs.push(`manifest 引用了不存在的契约 ${id}`);
    if (!KINDS.has(e.kind)) errs.push(`契约 ${id}：kind 必须是 ${[...KINDS].join('|')}`);
    if (!Array.isArray(e.verify) || e.verify.length === 0) errs.push(`契约 ${id}：verify 不能为空`);
    for (const v of e.verify ?? []) if (!exists(v)) errs.push(`契约 ${id}：verify 路径不存在 ${v}`);
    if (!Array.isArray(e.owner) || e.owner.length === 0) errs.push(`契约 ${id}：owner 不能为空（声明守护的文件范围）`);
  }
  return errs;
}

/** 纯函数：已绑定 id 集合 = 强（manifest）∪ 弱（点名）。 */
export function boundSet(manifest, weak) {
  const s = new Set(Object.keys(manifest.contracts ?? {}).map(Number));
  for (const id of weak.keys()) s.add(id);
  return s;
}

export function analyze(root = ROOT) {
  const contracts = parseContracts(root);
  const { manifest, duplicateErrors } = loadManifestWithDuplicateErrors(root);
  const weak = weakMentions(root);
  const strongSet = new Set(Object.keys(manifest.contracts ?? {}).map(Number));
  const weakOnly = [...weak.keys()].filter((id) => contracts.has(id) && !strongSet.has(id)).sort((a, b) => a - b);
  const bound = boundSet(manifest, weak);
  const unbound = [...contracts.keys()].filter((id) => !bound.has(id)).sort((a, b) => a - b);
  const errs = [...duplicateErrors, ...validateManifest(manifest, contracts, (p) => existsSync(path.join(root, p)))];
  return { contracts, manifest, weak, strongSet, weakOnly, bound, unbound, errs };
}

export function diffBaseline(unbound, baselineIds) {
  const base = new Set(baselineIds);
  return {
    newUnbound: unbound.filter((id) => !base.has(id)),
    nowBound: [...base].filter((id) => !unbound.includes(id)),
  };
}

export function diffFullBaseline(analysis, baseline) {
  const dUnbound = diffBaseline(analysis.unbound, baseline.unbound ?? []);
  const hasWeakBaseline = Array.isArray(baseline.weakLegacy);
  const baseWeak = new Set(hasWeakBaseline ? baseline.weakLegacy : []);
  const newWeakOnly = hasWeakBaseline ? analysis.weakOnly.filter((id) => !baseWeak.has(id)) : [];
  const promotedWeak = hasWeakBaseline ? [...baseWeak].filter((id) => analysis.strongSet.has(id)) : [];
  return {
    ...dUnbound,
    hasWeakBaseline,
    newWeakOnly,
    promotedWeak,
  };
}

function loadBaseline(root = ROOT) {
  const f = path.join(root, BASELINE);
  return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : { unbound: [], weakLegacy: [], history: [] };
}

function main(argv) {
  if (argv.includes('--selftest')) return selftest();
  const a = analyze(ROOT);
  if (a.contracts.size < 10) {
    console.error(`[contract-verify] 仅解析到 ${a.contracts.size} 条契约，docs/agents 解析失败（fail-closed）`);
    return 1;
  }
  const strong = Object.keys(a.manifest.contracts ?? {}).length;
  if (argv.includes('--report')) {
    const byDomain = {};
    for (const id of a.unbound) (byDomain[a.contracts.get(id).domain] ??= []).push(id);
    console.log(`[contract-verify] 契约 ${a.contracts.size} 条：强绑定 ${strong}，仅弱绑定（存量债务）${a.weakOnly.length}，弱绑定点名总数 ${[...a.weak.keys()].filter((id) => a.contracts.has(id)).length}，未绑定 ${a.unbound.length}`);
    for (const [d, ids] of Object.entries(byDomain)) console.log(`  ${d.padEnd(18)} 未绑定 ${String(ids.length).padStart(3)}：${ids.join(',')}`);
    return 0;
  }
  const baseline = loadBaseline(ROOT);
  const d = diffFullBaseline(a, baseline);
  if (argv.includes('--update-baseline')) {
    const ri = argv.indexOf('--reason');
    const reason = ri >= 0 ? argv[ri + 1] : null;
    if (a.errs.length) {
      console.error(`[contract-verify] manifest 有误，拒绝落账：\n  ${a.errs.join('\n  ')}`);
      return 1;
    }
    const regressions = [...d.newUnbound, ...d.newWeakOnly];
    if (regressions.length && !argv.includes('--accept-regression')) {
      if (d.newUnbound.length) {
        console.error(`[contract-verify] 拒绝更新：新契约 ${d.newUnbound.join(',')} 未绑定校验。`);
      }
      if (d.newWeakOnly.length) {
        console.error(`[contract-verify] 拒绝更新：新契约 ${d.newWeakOnly.join(',')} 仅弱绑定点名（新契约只认强绑定）。`);
      }
      console.error('  先补强绑定（scripts/contract-verify.json），或 --accept-regression --reason <理由>');
      return 1;
    }
    if (!reason) {
      console.error('[contract-verify] --update-baseline 必须带 --reason <理由>');
      return 2;
    }
    writeFileSync(
      path.join(ROOT, BASELINE),
      `${JSON.stringify({
        unbound: a.unbound,
        weakLegacy: a.weakOnly,
        history: [
          ...(baseline.history ?? []),
          {
            date: new Date().toISOString().slice(0, 10),
            reason,
            unbound: a.unbound.length,
            weakLegacy: a.weakOnly.length,
            newlyBound: d.nowBound.length + d.promotedWeak.length,
            regressed: regressions.length,
          },
        ],
      }, null, 2)}\n`,
    );
    console.log(`[contract-verify] 基线已更新：未绑定 ${a.unbound.length}，仅弱绑定存量 ${a.weakOnly.length}`);
    return 0;
  }
  let bad = false;
  for (const e of a.errs) {
    bad = true;
    console.error(`[contract-verify] ${e}`);
  }
  for (const id of d.newUnbound) {
    bad = true;
    console.error(`[contract-verify] 契约 ${id}（${a.contracts.get(id).title.slice(0, 40)}）没有任何可执行绑定：请在 ${MANIFEST} 登记强绑定 verify + owner`);
  }
  for (const id of d.newWeakOnly) {
    bad = true;
    console.error(`[contract-verify] 契约 ${id}（${a.contracts.get(id).title.slice(0, 40)}）只有测试/门禁弱点名，缺少强绑定（新契约只认强绑定）：请在 ${MANIFEST} 登记 kind + verify + owner`);
  }
  if (bad) return 1;
  const tightenCount = d.nowBound.length + d.promotedWeak.length;
  console.log(`[contract-verify] OK：契约 ${a.contracts.size} 条，强绑定 ${strong}，存量仅弱绑定 ${a.weakOnly.length} / 未绑定 ${a.unbound.length}（均在基线内）${tightenCount ? `；${tightenCount} 条已补强绑定，可 --update-baseline 收紧` : ''}`);
  return 0;
}

function selftest() {
  const fails = [];
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'contract-verify-'));
  const put = (rel, text) => {
    mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
    writeFileSync(path.join(tmp, rel), text);
  };
  try {
    put('docs/agents/x.md', '## 契约\n\n1. **甲契约（强制）**：正文\n\n2. **乙契约**：正文\n\n3. **丙契约**：正文\n\n4. **丁契约**：正文\n');
    put('src/a.test.ts', "// 守 契约 2\nit('x',()=>{});\n");
    put('src/real.ts', '// 契约 3 只在生产代码里点名，不算绑定\n');
    put('scripts/g.mjs', '// 门禁，守 契约 4\n');
    put('src/guard.test.ts', 'it(1)');
    put(MANIFEST, JSON.stringify({ contracts: { 1: { kind: 'invariant', verify: ['src/guard.test.ts'], owner: ['src/**'] } } }));
    let a = analyze(tmp);
    if (a.unbound.join() !== '3') fails.push(`未绑定应只剩 3（生产代码点名不算），实际 ${a.unbound}`);
    if (a.weakOnly.join() !== '2,4') fails.push(`weakOnly 应为 2,4，实际 ${a.weakOnly}`);
    if (a.errs.length) fails.push(`合法 manifest 不应报错：${a.errs}`);

    // 新契约只认强绑定：冻结 weakLegacy=[2,4]、unbound=[3] 后，新增契约 5 仅弱点名必须被拒绝
    const frozenBase = { unbound: [3], weakLegacy: [2, 4] };
    put(
      'docs/agents/x.md',
      '## 契约\n\n1. **甲契约（强制）**：正文\n\n2. **乙契约**：正文\n\n3. **丙契约**：正文\n\n4. **丁契约**：正文\n\n5. **戊契约**：正文\n',
    );
    put('src/a.test.ts', "// 守 契约 2\n// 守 契约 5\nit('x',()=>{});\n");
    a = analyze(tmp);
    let df = diffFullBaseline(a, frozenBase);
    if (df.newWeakOnly.join() !== '5') {
      fails.push(`新契约仅弱点名必须被 newWeakOnly 拦下，实际 ${JSON.stringify(df.newWeakOnly)}`);
    }
    // 补上强绑定后通过
    put(
      MANIFEST,
      JSON.stringify({
        contracts: {
          1: { kind: 'invariant', verify: ['src/guard.test.ts'], owner: ['src/**'] },
          5: { kind: 'invariant', verify: ['src/a.test.ts'], owner: ['src/**'] },
        },
      }),
    );
    a = analyze(tmp);
    df = diffFullBaseline(a, frozenBase);
    if (df.newWeakOnly.length !== 0 || df.newUnbound.length !== 0) {
      fails.push(`补强绑定后应放行，实际 ${JSON.stringify(df)}`);
    }

    // 强绑定腐烂：verify 路径被删
    rmSync(path.join(tmp, 'src/guard.test.ts'));
    a = analyze(tmp);
    if (!a.errs.some((e) => e.includes('verify 路径不存在'))) fails.push('verify 路径不存在必须报错');
    // 重复 JSON 键（如 3-way merge 残留重复契约条，含转义键等价重复）必须报错
    put(
      MANIFEST,
      '{\n  "contracts": {\n    "1": { "kind": "invariant", "verify": ["src/a.test.ts"], "owner": ["a"] },\n    "\\u0031": { "kind": "invariant", "verify": ["src/a.test.ts"], "owner": ["a"] }\n  }\n}\n',
    );
    a = analyze(tmp);
    if (!a.errs.some((e) => e.includes('重复键'))) fails.push(`重复 JSON 键（含转义）必须报错，实际 ${a.errs}`);

    // manifest 非法 kind / 空 owner / 幽灵契约
    put(MANIFEST, JSON.stringify({ contracts: { 1: { kind: 'x', verify: ['src/a.test.ts'], owner: [] }, 99: { kind: 'process', verify: ['src/a.test.ts'], owner: ['a'] } } }));
    a = analyze(tmp);
    if (a.errs.length < 3) fails.push(`非法 kind / 空 owner / 幽灵契约应各报一条，实际 ${a.errs.length}`);
    // 棘轮
    let d = diffBaseline([3, 5], [3]);
    if (d.newUnbound.join() !== '5') fails.push('新增未绑定契约必须被识别');
    d = diffBaseline([], [3]);
    if (d.nowBound.join() !== '3') fails.push('已绑定的存量必须被识别');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  if (fails.length) {
    for (const f of fails) console.error(`[contract-verify selftest] FAIL: ${f}`);
    return 1;
  }
  console.log('[contract-verify selftest] OK（生产点名不算 / 新契约只认强绑定 / manifest 腐烂 / 非法条目 / 棘轮）');
  return 0;
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
