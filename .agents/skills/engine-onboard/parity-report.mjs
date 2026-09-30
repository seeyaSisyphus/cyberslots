#!/usr/bin/env node
/**
 * parity-report — 引擎对齐状态的逐面报告（只读）。
 *
 * 与 `test/engineParity.test.ts` 共用同一份矩阵与核对器；测试是「门」（红/绿），
 * 本脚本是「镜」（把每个引擎在矩阵面上的表态摊开给人看；另附能力面三态）。用法：
 *
 *   node .agents/skills/engine-onboard/parity-report.mjs              # 总览 + 硬违例
 *   node .agents/skills/engine-onboard/parity-report.mjs --engine dsh # 单引擎逐面清单（能力面三态 + 注册/兜底面）
 *   node .agents/skills/engine-onboard/parity-report.mjs --selftest     # 门禁规则自检
 *
 * 新引擎接入时：先跑 --engine <id>，把每一面的表态补齐。
 */

import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { build } from 'esbuild';

/** 矩阵与核对器是 TS（Node 原生类型剥离要求相对导入带扩展名，vitest 用 bundler
 *  解析所以没这问题）；这里按 `scripts/smoke-subagent-transcript.mjs` 的既定手法
 *  用 esbuild 打个临时 bundle 再 import —— 与测试共用同一份**源码**真源。 */
const dir = mkdtempSync(join(tmpdir(), 'parity-report-'));
const entry = join(dir, 'entry.ts');
const abs = (rel) => JSON.stringify(join(process.cwd(), rel).replace(/\\/g, '/'));
writeFileSync(
  entry,
  `export { ENGINE_PARITY, ENGINE_PARITY_FACES, PARITY_ENGINES } from ${abs('test/engineParity.matrix.ts')};
export { collectReport, formatViolations } from ${abs('test/engineParity.guard.ts')};
export { ENGINE_CAPABILITIES, CAPABILITY_FACE_IDS, CAPABILITY_FACE_META } from ${abs('src/shared/engineCapabilities.ts')};
export { collectCapabilityRules } from ${abs('test/engineCapability.rules.ts')};`,
);
const out = join(dir, 'bundle.mjs');
await build({ entryPoints: [entry], outfile: out, bundle: true, format: 'esm', platform: 'node', logLevel: 'error' });
const bundle = out;
const { ENGINE_PARITY, ENGINE_PARITY_FACES, PARITY_ENGINES, collectReport, formatViolations, ENGINE_CAPABILITIES, CAPABILITY_FACE_IDS } =
  await import(pathToFileURL(out).href);

const pad = (s, n) => {
  const str = String(s);
  // 中文按 2 字宽计，保证表格对齐。
  const width = [...str].reduce((w, ch) => w + (/[一-龥]/.test(ch) ? 2 : 1), 0);
  return str + ' '.repeat(Math.max(0, n - width));
};

const argv = process.argv.slice(2);

// --selftest：**连通性自检** —— 证明规则层可运行且返回结构化违例。
// ⚠ 它**不**证明「规则真会拦」：合成反例逐条断言在 `test/engineCapability.rules.test.ts`
// 里（那才是「会拦」的证据）。此处若发现真仓库输出为空，也只是提示「规则没跑起来」，
// 不等于门禁有效 —— 别把本开关当门禁强度的证明。
if (argv.includes('--selftest')) {
  const { collectCapabilityRules } = await import(pathToFileURL(bundle).href);
  console.log('parity-report --selftest：能力面规则连通性自检');
  const rules = collectCapabilityRules();
  const codes = new Set(rules.map((v) => v.code));
  console.log(`  真仓库规则输出 ${rules.length} 条，涉及码：${[...codes].join(', ') || '（无）'}`);
  console.log('  ✓ 规则层可运行且返回结构化违例（「真会拦」由 test/engineCapability.rules.test.ts 的合成反例证明）');
  process.exit(0);
}

const engineArg = (() => {
  const i = argv.indexOf('--engine');
  return i >= 0 ? argv[i + 1] : undefined;
})();

if (engineArg && !PARITY_ENGINES.includes(engineArg)) {
  console.error(`未知引擎 "${engineArg}"。已知：${PARITY_ENGINES.join(' / ')}`);
  process.exit(2);
}

const { violations, warnings } = collectReport();

if (!engineArg) {
  console.log(`引擎对齐总览（${ENGINE_PARITY_FACES.length} 面 × ${PARITY_ENGINES.length} 引擎）\n`);
  console.log(pad('engine', 14) + pad('registered', 12) + pad('waived', 9) + pad('legacy', 8));
  console.log('-'.repeat(43));
  for (const e of PARITY_ENGINES) {
    let reg = 0;
    let wav = 0;
    let leg = 0;
    for (const f of ENGINE_PARITY_FACES) {
      const cell = ENGINE_PARITY[f.id]?.[e];
      if (!cell) continue;
      if (cell.kind === 'registered') reg++;
      else if (cell.kind === 'waived') wav++;
      else leg++;
    }
    console.log(pad(e, 14) + pad(reg, 12) + pad(wav, 9) + pad(leg, 8));
  }
  console.log('\n硬违例 ' + violations.length + ' 项；弱提示 ' + warnings.length + ' 项（不失败）');
  if (violations.length) console.log('\n' + formatViolations(violations));
  if (warnings.length) console.log('\n' + formatViolations(warnings));
  process.exit(violations.length ? 1 : 0);
}

// 单引擎逐面清单（新引擎接入时的填空视图）
// 先摊**能力面三态**（Phase 1 契约；与下面的注册/兜底矩阵互补，两者互相独立）。
console.log(`引擎 ${engineArg} 的能力面三态表态（${CAPABILITY_FACE_IDS.length} 面）\n`);
const capRow = ENGINE_CAPABILITIES[engineArg] ?? {};
for (const f of CAPABILITY_FACE_IDS) {
  const d = capRow[f];
  const state = d?.state ?? '（缺格）';
  const note =
    d?.state === 'native'
      ? `锚点 ${d.anchor.file} :: ${d.anchor.title}`
      : d?.state === 'emulated'
        ? `via ${d.via}`
        : d?.state === 'unsupported'
          ? d.reason
          : '';
  console.log(`[${pad(state, 12)}] ${pad(f, 22)} ${String(note).slice(0, 100)}`);
}
console.log(`\n引擎 ${engineArg} 的注册/兜底逐面表态（${ENGINE_PARITY_FACES.length} 面）\n`);
for (const f of ENGINE_PARITY_FACES) {
  const cell = ENGINE_PARITY[f.id]?.[engineArg];
  const kind = cell?.kind ?? '（缺格）';
  const note = cell?.kind === 'waived' ? cell.reason : cell?.kind === 'legacy' ? cell.fixTask : '';
  console.log(`[${pad(kind, 12)}] ${pad(f.id, 34)} ${f.stage}`);
  if (note) console.log(`               ↳ ${note}`);
  console.log(`               · 漏了会怎样：${f.consequence}`);
}
process.exit(0);
