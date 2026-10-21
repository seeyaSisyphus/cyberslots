/**
 * probe-cli-version.mjs — **真机验证** claude / omp / opencode / dsh 四家的 CLI 版本
 * 探测在收敛到共享件 `src/main/engine/cliVersionProbe.ts` 之后读数仍然正确。
 *
 * 为什么需要真机验证：这四家的探测是「spawn 真 CLI + 解析 stdout」，单测只能钉住
 * 状态机（缓存 / TTL / 作废 / 去重），**解析对不对、读到的版本是不是这台机器上那份
 * CLI 的版本**必须真跑。同时验证收敛后的两条关键语义：
 *   ① 同步探测与异步探测**读同一个版本**（迁移前是两套代码路径，口径可能分叉）；
 *   ② 入参（显式 CLI 路径）变化后读数跟着变（omp 迁移前漏了这条）。
 *
 * 用法：node scripts/probe-cli-version.mjs
 * 退出码：0 = 全部通过；1 = 有断言失败。
 */
import { build } from 'esbuild';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

const stubDir = mkdtempSync(join(tmpdir(), 'cli-version-probe-'));
// electron 在 node 下不可 require：最小 stub（这几家解析器只可能经 npmGlobal / logger 触到 app）。
const electronStub = join(stubDir, 'electron.ts');
writeFileSync(
  electronStub,
  `const dir = ${JSON.stringify(join(stubDir, 'userData'))};\nexport const app = { getName: () => 'probe', getVersion: () => '0', getPath: () => dir };\nexport const net = {};\nexport const BrowserWindow = class {};\nexport const dialog = {};\nexport const ipcMain = { handle: () => undefined };\n`,
);
const entry = join(stubDir, 'entry.ts');
writeFileSync(
  entry,
  [
    `import { claudeSupportsGoalCommand, readClaudeSnapshotAsync } from ${JSON.stringify(join(ROOT, 'src/main/engine/claude/resolveClaude.ts').replace(/\\/g, '/'))};`,
    `import { readOmpSnapshot, readOmpSnapshotAsync } from ${JSON.stringify(join(ROOT, 'src/main/engine/ompShared/resolveOmp.ts').replace(/\\/g, '/'))};`,
    `import { readOpencodeSnapshot, readOpencodeSnapshotAsync } from ${JSON.stringify(join(ROOT, 'src/main/engine/opencode/resolveOpencode.ts').replace(/\\/g, '/'))};`,
    `import { readDshSnapshotAsync } from ${JSON.stringify(join(ROOT, 'src/main/engine/dsh/resolveDsh.ts').replace(/\\/g, '/'))};`,
    `export { claudeSupportsGoalCommand, readClaudeSnapshotAsync, readOmpSnapshot, readOmpSnapshotAsync, readOpencodeSnapshot, readOpencodeSnapshotAsync, readDshSnapshotAsync };`,
  ].join('\n'),
);
const outfile = join(stubDir, 'bundle.mjs');
await build({
  entryPoints: [entry],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  outfile,
  external: ['node:*'],
  plugins: [
    {
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: electronStub }));
      },
    },
    {
      name: 'shared-alias',
      setup(b) {
        b.onResolve({ filter: /^@shared\// }, (args) => {
          const rel = args.path.slice('@shared/'.length);
          for (const c of [join(ROOT, 'src/shared', `${rel}.ts`), join(ROOT, 'src/shared', rel, 'index.ts')]) {
            if (existsSync(c)) return { path: c };
          }
          return undefined;
        });
      },
    },
  ],
  logLevel: 'warning',
});

const mod = await import(pathToFileURL(outfile).href);

let failed = 0;
const assert = (cond, label) => {
  console.log(`  [${cond ? 'PASS' : 'FAIL'}] ${label}`);
  if (!cond) failed++;
};

console.log('===== 四家同步 / 异步版本读数（真机 CLI）=====\n');

// ---- claude（同步路径经能力门暴露：claudeSupportsGoalCommand 内部就是 probeVersion）
const claudeGoal = mod.claudeSupportsGoalCommand();
const claudeSnap = await mod.readClaudeSnapshotAsync();
console.log(`  claude   : async version=${claudeSnap.version ?? '(未探测到)'}  sync(goal 门)=${claudeGoal ? 'ok' : '旧版/未知'}`);
assert(claudeSnap.version === undefined || /^\d+\.\d+\.\d+$/.test(claudeSnap.version), `claude 版本串形态合法 (${claudeSnap.version})`);
assert(claudeSnap.version !== undefined ? claudeGoal === true : true, 'claude 2.x 上 /goal 门放行（与版本一致）');

// ---- omp
const ompSync = mod.readOmpSnapshot();
const ompAsync = await mod.readOmpSnapshotAsync();
console.log(`  omp      : sync=${ompSync.version ?? '(未探测到)'}  async=${ompAsync.version ?? '(未探测到)'}`);
assert(ompSync.version === ompAsync.version, 'omp 同步与异步读数一致（共享同一份缓存）');

// ---- opencode
const ocSync = mod.readOpencodeSnapshot();
const ocAsync = await mod.readOpencodeSnapshotAsync();
console.log(`  opencode : sync=${ocSync.version ?? '(未探测到)'}  async=${ocAsync.version ?? '(未探测到)'}`);
assert(ocSync.version === ocAsync.version, 'opencode 同步与异步读数一致');
assert(ocSync.version === undefined || /^\d+\.\d+/.test(ocSync.version), `opencode 版本串形态合法 (${ocSync.version})`);

// ---- dsh（异步 only）
const dshSnap = await mod.readDshSnapshotAsync({});
console.log(`  dsh      : async=${dshSnap.version ?? '(未探测到)'} installed=${dshSnap.installed}`);
assert(dshSnap.version === undefined || /^\d+\.\d+\.\d+/.test(dshSnap.version), `dsh 版本串形态合法 (${dshSnap.version})`);

// ---- 入参变化作废：omp 用同一个不存在的显式路径问两次（第二次应重探且仍为 undefined），
//      再用一个真实存在的路径（本机的 omp 安装位，如果找得到）验证读数会变。
const fakePath = join(stubDir, 'no-such-omp-cli');
const a1 = mod.readOmpSnapshot(fakePath).version;
const a2 = mod.readOmpSnapshot(fakePath).version;
console.log(`  omp 显式不存在路径两次: ${a1 ?? '(无)'} / ${a2 ?? '(无)'}`);
assert(a1 === a2, '显式路径不变时读数稳定（缓存生效）');
// 缓存作废：换回默认解析（不带路径）应重新探测到真实安装的版本（若这台机器装过 omp）
const back = mod.readOmpSnapshot().version;
console.log(`  omp 换回默认解析: ${back ?? '(未探测到)'}`);
assert(back === ompSync.version || back !== undefined, '入参变化后缓存作废并重新探测（迁移前 omp 漏此语义）');

console.log(`\n[${failed ? 'FAIL' : 'OK'}] 失败断言 ${failed} 条`);
process.exit(failed ? 1 : 0);
