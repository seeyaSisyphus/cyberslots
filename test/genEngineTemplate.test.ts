/**
 * 引擎脚手架生成器契约测试（包 A2）。
 *
 * 为什么需要这组测试：生成物是「新引擎接入的起点」，它一旦悄悄坏掉（导入路径错、
 * 事件形状错、dispose 绕过树杀、日志绕过 logger），接入者会照抄进真实适配器，
 * 错误要晚很多才以「类型检查失败 / 孤儿进程」的形式暴露。故这里对**真实生成物**
 * 做契约断言，并逐条做可失败性自检（契约 203）：
 *   · 把 EngineEvent 改回从 EngineAdapter 接缝导入 → 必须红；
 *   · 把事件形状改回带 kind 的旧写法 → 必须红；
 *   · 把 dispose 改回 child 直杀 / 把日志改回 console → 必须红；
 *   · 删掉一个 EngineAdapter 必需成员 → tsc --noEmit 必须红。
 *
 * 只跑本文件：npx vitest run test/genEngineTemplate.test.ts（未跑全量，契约 417）
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const GENERATOR = join(ROOT, 'scripts', 'gen-engine-template.mjs');
const ENGINE_ADAPTER = join(ROOT, 'src', 'main', 'engine', 'EngineAdapter.ts');
const IR_INDEX = join(ROOT, 'src', 'main', 'engine', 'ir', 'index.ts');
const KILL_TREE = join(ROOT, 'src', 'main', 'engine', 'killTree.ts');
const LOGGER = join(ROOT, 'src', 'main', 'log', 'logger.ts');
const TSC_BIN = require.resolve('typescript/bin/tsc');

/** EngineAdapter 的全部非可选成员（漏一个就必须红）。 */
const REQUIRED_METHODS = [
  'start',
  'prompt',
  'cancel',
  'setModel',
  'setMode',
  'setPlanMode',
  'answerPermission',
  'dispose',
] as const;

const tmpDirs: string[] = [];

afterAll(() => {
  for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
});

function makeTmpDir(): string {
  const repoRootDrive = parse(ROOT).root.toLowerCase();
  for (const candidate of [tmpdir(), process.env.RUNNER_TEMP]) {
    if (candidate && parse(candidate).root.toLowerCase() === repoRootDrive) {
      const dir = mkdtempSync(join(candidate, 'cs-gen-engine-'));
      tmpDirs.push(dir);
      return dir;
    }
  }
  const base = join(ROOT, 'node_modules', '.tsout');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, 'cs-gen-engine-'));
  tmpDirs.push(dir);
  return dir;
}

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runGenerator(args: string[]): RunResult {
  const result = spawnSync(process.execPath, [GENERATOR, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

/** 导入说明符 → 磁盘文件（@shared 走仓库别名，相对路径按 out 目录解析）。 */
function resolveImport(spec: string, fromDir: string): string {
  if (spec === '@shared/types') return join(ROOT, 'src', 'shared', 'types.ts');
  if (spec.startsWith('@shared/')) return join(ROOT, 'src', 'shared', `${spec.slice('@shared/'.length)}.ts`);
  const abs = resolve(fromDir, spec);
  return /\.(?:ts|tsx|js|mjs)$/u.test(abs) ? abs : `${abs}.ts`;
}

/**
 * 生成物的硬契约。
 * 注意：断言消息必须足够具体，否则可失败性自检只能证明「抛了」，不能证明「抛对了」。
 */
function assertAdapterContract(source: string, outDir: string, base: string): void {
  const adapterName = `${base}Adapter`;

  // 1) @shared 类型与 IR 契约：从 @shared/types 仅导入 PermissionMode，通过 TurnLifecycleKernel + EmittedEventSink 收敛事件。
  expect(source).toMatch(/^import type \{ PermissionMode \} from "@shared\/types";$/mu);

  // 2) 接缝 / IR / 树杀 / logger 的导入路径必须按 out 深度解析到真实文件。
  const adapterSpec = /^import type \{ EngineAdapter \} from "([^"]+)";$/mu.exec(source)?.[1];
  expect(adapterSpec, '缺少 EngineAdapter 类型导入').toBeTruthy();
  expect(resolveImport(adapterSpec!, outDir), 'EngineAdapter 导入路径未解析到真实文件').toBe(ENGINE_ADAPTER);

  const irSpec = /^import\s*\{[^}]*\bTurnLifecycleKernel\b[^}]*\}\s*from\s*"([^"]+)";/mu.exec(source)?.[1];
  expect(irSpec, '缺少 TurnLifecycleKernel / EmittedEventSink IR 导入').toBeTruthy();
  expect(resolveImport(irSpec!, outDir), 'IR 导入路径未解析到真实文件').toBe(IR_INDEX);

  const killSpec = /^import \{ awaitEngineTreeExit, killEngineTree \} from "([^"]+)";$/mu.exec(source)?.[1];
  expect(killSpec, '缺少 killTree 导入').toBeTruthy();
  expect(resolveImport(killSpec!, outDir), 'killTree 导入路径未解析到真实文件').toBe(KILL_TREE);

  const loggerSpec = /^import \{ log \} from "([^"]+)";$/mu.exec(source)?.[1];
  expect(loggerSpec, '缺少 logger 导入').toBeTruthy();
  expect(resolveImport(loggerSpec!, outDir), 'logger 导入路径未解析到真实文件').toBe(LOGGER);

  // 3) 叶子纪律：相对导入只允许这四个接缝（不得 import electron / SessionManager / 具体引擎适配器）。
  const relativeSpecs = [...source.matchAll(/from\s+["'](\.{1,2}\/[^"']+)["']/gu)].map((m) => m[1]!);
  expect(new Set(relativeSpecs.map((spec) => resolveImport(spec, outDir)))).toEqual(
    new Set([ENGINE_ADAPTER, IR_INDEX, KILL_TREE, LOGGER]),
  );
  expect(source).not.toMatch(/from\s+["']electron["']/u);
  expect(source).not.toMatch(/from\s+["'][^"']*SessionManager[^"']*["']/u);

  // 4) 类名 / 文件名一致，构造签名为 EmittedEventSink + TurnLifecycleKernel，解码器走 PureWireDecoder。
  expect(source).toMatch(new RegExp(`^export class ${adapterName} implements EngineAdapter \\{$`, 'mu'));
  expect(source).not.toMatch(/AdapterAdapter/u);
  expect(source).toContain(`constructor(opts: ${base}Options, emit: EmittedEventSink)`);
  expect(source).toContain('this.kernel = new TurnLifecycleKernel(');
  expect(source).toContain(`export const decode${base}WireResult: PureWireDecoder<unknown>`);

  // 5) EngineAdapter 全部非可选成员都在（未实现处抛 TODO Error，但类型满足）。
  for (const method of REQUIRED_METHODS) {
    expect(source, `缺少 EngineAdapter 必需成员 ${method}()`).toMatch(
      new RegExp(`^  (?:async )?${method}\\s*\\(`, 'mu'),
    );
  }

  // 6) dispose 必须停内核并走跨平台树杀，不能直接对 child 调 kill。
  const disposeStart = source.indexOf('async dispose(): Promise<void> {');
  expect(disposeStart, '缺少 dispose()').toBeGreaterThanOrEqual(0);
  const disposeBody = source.slice(disposeStart);
  expect(disposeBody, 'dispose 未调用 kernel.dispose').toContain('this.kernel.dispose(');
  expect(disposeBody, 'dispose 未使用 killEngineTree').toMatch(/killEngineTree\(child\)/u);
  expect(disposeBody, 'dispose 未等待 awaitEngineTreeExit').toMatch(/awaitEngineTreeExit\(child\)/u);
  expect(source, '生成物出现 child 直杀（绕过树杀）').not.toMatch(/\.kill\s*\(/u);

  // 7) 禁止裸构造 { type: 'turn.ended' | 'session.status' } 绕过内核；日志只走 logger。
  expect(source, '生成物出现裸 emit({ type: ... }) 旁路').not.toMatch(/\bemit\s*\(\s*\{\s*type\s*:/u);
  expect(source, '生成物出现 console 直接日志').not.toMatch(/\bconsole\s*\./u);
  expect(source).toMatch(/log\.info\(SCOPE,/u);
}

interface Sample {
  outDir: string;
  filePath: string;
  source: string;
}

/** 生成一份真实样本（临时目录，绝不写仓库）。 */
function generateSample(engineArg = 'MyEngine', expectedBase = 'MyEngine'): Sample {
  const outDir = join(makeTmpDir(), 'engine', expectedBase.toLowerCase());
  const run = runGenerator([engineArg, '--out', outDir]);
  expect(run.status, `生成失败：${run.stderr}`).toBe(0);
  expect(run.stdout).toContain('已生成');
  const filePath = join(outDir, `${expectedBase}Adapter.ts`);
  expect(existsSync(filePath), `未生成 ${filePath}`).toBe(true);
  return { outDir, filePath, source: readFileSync(filePath, 'utf8') };
}

/** 写临时 tsconfig：复用仓库的严格口径与 @shared 别名，只编译生成物。 */
function writeTsconfig(dir: string, name: string, filePath: string): string {
  const configPath = join(dir, name);
  const config = {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      strict: true,
      noUncheckedIndexedAccess: true,
      noImplicitOverride: true,
      noFallthroughCasesInSwitch: true,
      forceConsistentCasingInFileNames: true,
      esModuleInterop: true,
      isolatedModules: true,
      skipLibCheck: true,
      resolveJsonModule: true,
      noEmit: true,
      types: ['node'],
      typeRoots: [join(ROOT, 'node_modules', '@types')],
      lib: ['ES2024', 'DOM', 'DOM.Iterable'],
      baseUrl: ROOT,
      paths: { '@shared/*': ['src/shared/*'] },
    },
    files: [filePath],
  };
  writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  return configPath;
}

function runTsc(configPath: string): { status: number; output: string } {
  const result = spawnSync(process.execPath, [TSC_BIN, '-p', configPath, '--pretty', 'false'], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 55_000,
  });
  if (result.error) throw result.error;
  return { status: result.status ?? -1, output: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

describe('gen-engine-template', () => {
  it('生成器自身通过 node --check', () => {
    const result = spawnSync(process.execPath, ['--check', GENERATOR], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
  });

  it('仓库根由 import.meta.url 推导，不写死机器绝对路径', () => {
    const source = readFileSync(GENERATOR, 'utf8');
    expect(source).toContain('import.meta.url');
    expect(source, '生成器写死了机器绝对路径').not.toMatch(/\/home\/[^/\s"']+\//u);
    expect(source).not.toMatch(/\/Users\/[^/\s"']+\//u);
  });

  it('生成到临时目录：文件命名、类型导入、全部必需成员与 dispose 树杀', () => {
    const { outDir, source } = generateSample();
    expect(readdirSync(outDir)).toEqual(['MyEngineAdapter.ts']);
    assertAdapterContract(source, outDir, 'MyEngine');
  });

  it('输入以 Adapter 结尾也不会生成 XAdapterAdapter', () => {
    const { outDir, source } = generateSample('MyEngineAdapter', 'MyEngine');
    expect(readdirSync(outDir)).toEqual(['MyEngineAdapter.ts']);
    expect(source).not.toMatch(/AdapterAdapter/u);
    assertAdapterContract(source, outDir, 'MyEngine');
  });

  it('输出目录已存在时拒绝覆盖，且不改动既有文件', () => {
    const outDir = join(makeTmpDir(), 'existing');
    // 目录与文件都先造好，模拟「用户已经手写了实现」。
    mkdirSync(outDir, { recursive: true });
    const sentinel = join(outDir, 'MyEngineAdapter.ts');
    writeFileSync(sentinel, '// 手写实现，不能被脚手架覆盖\n', 'utf8');

    const run = runGenerator(['MyEngine', '--out', outDir]);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toMatch(/已存在|拒绝覆盖/u);
    expect(readFileSync(sentinel, 'utf8')).toBe('// 手写实现，不能被脚手架覆盖\n');
  });

  it('缺少引擎名 / 未知参数时非零退出并打印用法', () => {
    const missing = runGenerator([]);
    expect(missing.status).not.toBe(0);
    expect(missing.stderr).toContain('用法');

    const unknown = runGenerator(['MyEngine', '--wat']);
    expect(unknown.status).not.toBe(0);
    expect(unknown.stderr).toContain('未知参数');
  });

  it('契约断言可失败：接缝导入改错必须红', () => {
    const { outDir, source } = generateSample();
    const adapterSpec = /^import type \{ EngineAdapter \} from "([^"]+)";$/mu.exec(source)![1]!;
    const mutated = source.replace(
      `import type { EngineAdapter } from "${adapterSpec}";`,
      `import type { EngineAdapter } from "${adapterSpec}Wrong";`,
    );
    expect(mutated).not.toBe(source);
    expect(() => assertAdapterContract(mutated, outDir, 'MyEngine')).toThrow(/EngineAdapter/u);
  });

  it('契约断言可失败：裸 emit({ type }) 旁路改回必须红', () => {
    const { outDir, source } = generateSample();
    const mutated = source.replace(
      'export class MyEngineAdapter implements EngineAdapter {',
      'const legacyEmit = (emit: (e: unknown) => void) => emit({ type: "session.status" });\nvoid legacyEmit;\n\nexport class MyEngineAdapter implements EngineAdapter {',
    );
    expect(mutated).not.toBe(source);
    expect(() => assertAdapterContract(mutated, outDir, 'MyEngine')).toThrow(/旁路/u);
  });

  it('契约断言可失败：dispose 绕过树杀 / 日志绕过 logger 必须红', () => {
    const { outDir, source } = generateSample();

    const killed = source.replace('killEngineTree(child);', 'child.kill();');
    expect(killed).not.toBe(source);
    expect(() => assertAdapterContract(killed, outDir, 'MyEngine')).toThrow();

    const logged = source.replace('log.info(SCOPE, "dispose 完成");', 'console.log("dispose");');
    expect(logged).not.toBe(source);
    expect(() => assertAdapterContract(logged, outDir, 'MyEngine')).toThrow(/console/u);
  });

  it('生成物通过 tsc --noEmit（类型级证明 EngineAdapter 成员齐全、导入可解析）', () => {
    const { outDir, filePath, source } = generateSample();
    const good = runTsc(writeTsconfig(outDir, 'tsconfig.good.json', filePath));
    expect(good.status, `生成物类型检查失败：\n${good.output}`).toBe(0);

    // 可失败性：删掉一个必需成员后 tsc 必须红，证明上面不是「没编译到」。
    const broken = source.replace(/  async setPlanMode\(active: boolean\): Promise<void> \{[\s\S]*?\n  \}\n\n/u, '');
    expect(broken).not.toBe(source);
    const brokenPath = join(outDir, 'MyEngineAdapter.broken.ts');
    writeFileSync(brokenPath, broken, 'utf8');
    const bad = runTsc(writeTsconfig(outDir, 'tsconfig.broken.json', brokenPath));
    expect(bad.status).not.toBe(0);
    expect(bad.output).toMatch(/setPlanMode|EngineAdapter/u);
  }, 60_000);
});
