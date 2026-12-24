#!/usr/bin/env node
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SENTINELS = [
  'Harness blocked ',
  'Harness scripted error',
  '__CS_HARNESS__',
  '/trace/run',
  '/session/settle',
  'CS_HARNESS_PROFILE_DIR is required for engine isolation',
  'Harness replay fixture must contain an events array',
  'Harness write escaped the session sandbox',
  'CS_TEST_HARNESS',
  'CS_HARNESS_PROFILE_DIR',
  'CS_HARNESS_SANDBOX_DIR',
  'CS_HARNESS_WITH_REMOTE',
  'CS_TEST_LIVE',
  'CS_HARNESS_PRODUCTION_DATA_DIRS',
  'CS_STRICT_ISOLATION',
];
const TEXT_EXTENSIONS = new Set(['.js', '.cjs', '.mjs', '.html', '.json', '.map']);

function filesRecursively(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...filesRecursively(file));
    else if (entry.isFile() && TEXT_EXTENSIONS.has(extname(entry.name))) out.push(file);
  }
  return out;
}

function violationsInText(text, file) {
  return SENTINELS.filter((sentinel) => text.includes(sentinel)).map((sentinel) => ({ file, sentinel }));
}

export function scanHarnessArtifacts(outDir) {
  if (!existsSync(outDir)) throw new Error(`scan target does not exist: ${outDir}`);
  const violations = [];
  for (const file of filesRecursively(outDir)) {
    violations.push(...violationsInText(readFileSync(file, 'utf8'), file));
  }
  return violations;
}

function scanAsar(file) {
  const require = createRequire(import.meta.url);
  let asar;
  try {
    asar = require('@electron/asar');
  } catch {
    asar = require('asar');
  }
  const violations = [];
  for (const entry of asar.listPackage(file)) {
    // @electron/asar 的 listFiles 用宿主 path.join 生成条目（Windows 为反斜杠）；
    // 交给 asar.statFile/extractFile 时保留宿主分隔符，输出展示路径统一为正斜杠。
    const asarPath = entry.replace(/^[/\\]+/, '');
    const normalized = asarPath.replace(/\\/g, '/');
    if (!TEXT_EXTENSIONS.has(extname(asarPath))) continue;
    const stat = asar.statFile(file, asarPath);
    if (!stat || typeof stat !== 'object' || !('size' in stat)) continue;
    violations.push(...violationsInText(asar.extractFile(file, asarPath).toString('utf8'), `${file}#${normalized}`));
  }
  return violations;
}

async function selftest() {
  const dir = mkdtempSync(join(tmpdir(), 'cs-harness-artifact-guard-'));
  try {
    writeFileSync(join(dir, 'clean.js'), 'module.exports = { harnessEnabled: () => false };\n');
    if (scanHarnessArtifacts(dir).length !== 0) throw new Error('clean production stub was flagged');
    writeFileSync(join(dir, 'bad.js'), 'fetch("/session/settle"); window.__CS_HARNESS__ = {};\n');
    const esbuild = await import('esbuild');
    const minified = await esbuild.transform(
      "if (process.env.CS_TEST_HARNESS === '1') throw new Error('CS_HARNESS_PROFILE_DIR is required for engine isolation');",
      { minify: true, legalComments: 'none' },
    );
    writeFileSync(join(dir, 'minified.js'), minified.code);
    const hits = scanHarnessArtifacts(dir);
    if (
      !hits.some((hit) => hit.sentinel === '/session/settle') ||
      !hits.some((hit) => hit.sentinel === '__CS_HARNESS__') ||
      !hits.some((hit) => hit.sentinel === 'CS_HARNESS_PROFILE_DIR is required for engine isolation') ||
      !hits.some((hit) => hit.sentinel === 'CS_TEST_HARNESS')
    ) {
      throw new Error(`sentinel/minified counterexample was not rejected: ${JSON.stringify(hits)}`);
    }
    const unpacked = join(dir, 'app.asar.unpacked');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(unpacked, { recursive: true }));
    writeFileSync(join(unpacked, 'leak.js'), 'globalThis.hook = "__CS_HARNESS__";\n');
    if (!scanHarnessArtifacts(unpacked).some((hit) => hit.sentinel === '__CS_HARNESS__')) {
      throw new Error('app.asar.unpacked counterexample was not rejected');
    }
    rmSync(unpacked, { recursive: true, force: true });
    const require = createRequire(import.meta.url);
    let asar;
    try {
      asar = require('@electron/asar');
    } catch {
      asar = require('asar');
    }
    const jsNamedDir = join(dir, 'node_modules', 'asn1.js');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(jsNamedDir, { recursive: true }));
    writeFileSync(join(jsNamedDir, 'clean.json'), '{"ok":true}\n');
    writeFileSync(join(jsNamedDir, 'nested.js'), 'globalThis.leak = "__CS_HARNESS__";\n');
    const jsonNamedDir = join(dir, 'fake.json');
    await import('node:fs/promises').then(({ mkdir }) => mkdir(jsonNamedDir, { recursive: true }));
    writeFileSync(join(jsonNamedDir, 'index.mjs'), 'export const ok = 1;\n');
    const archive = join(dir, 'bad.asar');
    await asar.createPackage(dir, archive);
    const asarHits = scanAsar(archive);
    if (
      !asarHits.some((hit) => hit.sentinel === '/session/settle') ||
      !asarHits.some((hit) => hit.sentinel === '__CS_HARNESS__') ||
      !asarHits.some((hit) => hit.sentinel === '__CS_HARNESS__' && hit.file.endsWith('node_modules/asn1.js/nested.js'))
    ) {
      throw new Error(`asar sentinel counterexample was not rejected: ${JSON.stringify(asarHits)}`);
    }
    console.log('harness-artifact-guard --selftest: OK（生产 stub 放行，控制面/renderer/引擎隔离哨兵与 esbuild 压缩反例必红，asar 与 unpacked 反例必红）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  if (process.argv.includes('--selftest')) return selftest();
  const args = process.argv.slice(2);
  const outIndex = args.indexOf('--out');
  const asarIndex = args.indexOf('--asar');
  const resourcesIndex = args.indexOf('--resources');
  const outDir = outIndex >= 0 ? resolve(args[outIndex + 1]) : join(ROOT, 'out');
  const violations = scanHarnessArtifacts(outDir);
  const scanned = [outDir];
  if (asarIndex >= 0) {
    const asarFile = resolve(args[asarIndex + 1]);
    violations.push(...scanAsar(asarFile));
    scanned.push(asarFile);
    const unpacked = `${asarFile}.unpacked`;
    if (existsSync(unpacked)) {
      violations.push(...scanHarnessArtifacts(unpacked));
      scanned.push(unpacked);
    }
  }
  if (resourcesIndex >= 0) {
    const resourcesDir = resolve(args[resourcesIndex + 1]);
    violations.push(...scanHarnessArtifacts(resourcesDir));
    scanned.push(resourcesDir);
  }
  if (violations.length) {
    console.error(`[harness-artifact-guard] FAIL：产物含 ${violations.length} 处 Harness 残留`);
    for (const hit of violations) console.error(`  ✗ ${hit.file}: ${hit.sentinel}`);
    process.exit(1);
  }
  console.log(`[harness-artifact-guard] OK：${scanned.join(' + ')} 无 Harness 控制面/脚本引擎/Renderer Hook 残留`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(`[harness-artifact-guard] ${error?.message ?? error}`);
    process.exitCode = 1;
  });
}
