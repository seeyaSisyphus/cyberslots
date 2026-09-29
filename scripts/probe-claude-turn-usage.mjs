/**
 * probe-claude-turn-usage.mjs — 真机端到端验收：**回合用量 + t/s 分母**两条口径。
 *
 * 事故（2026-09-24 用户报「3000 t/s？没这么高吧」）：
 *   ① 分子：`result.modelUsage` 实测是**进程累计**（同进程帧2 = 帧1 + 自身），
 *      适配器按回合把它当逐回合量 ⇒ 每个回合的行 = 会话到当前为止的总量，
 *      越往后越离谱（末回合记 2.76M 输出 / 619M 上行，1M 窗口的 619 倍）。
 *   ② 分母：`outputDurationMs` 原本从「首个 delta 到达」起算，突发投递的引擎
 *      （omp 实测一个 thinking 块 97ms 到齐）会把整段生成量成毫秒级。
 *   两者相乘 ⇒ 界面出现 3012.8 / 31200.9 t/s。
 *
 * 本探针把真实适配器 + 真实 `TurnOutputDurationTracker` 串起来跑**真机回合**
 * （含工具循环，制造边界），断言：
 *   A. 第二回合的 usage 只是本回合自己的量（进程累计已差分）；
 *   B. 测得的 t/s 落在物理可信区间（> 0 且 < 1000）——分子分母同时修好的联合证据。
 *
 * 运行：node scripts/probe-claude-turn-usage.mjs
 * 退出码：0 = 全部断言通过；1 = 有断言失败。
 */
import { build } from 'esbuild';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

const stubDir = mkdtempSync(join(tmpdir(), 'claude-turn-usage-'));
writeFileSync(join(stubDir, 'compatAudit.ts'), `export const compatAudit = { record: () => undefined };\n`);
writeFileSync(
  join(stubDir, 'entry.ts'),
  `import { ClaudeAdapter } from ${JSON.stringify(join(ROOT, 'src/main/engine/claude/ClaudeAdapter.ts').replace(/\\/g, '/'))};\n` +
    `import { TurnOutputDurationTracker } from ${JSON.stringify(join(ROOT, 'src/main/engine/outputDuration.ts').replace(/\\/g, '/'))};\nexport { ClaudeAdapter, TurnOutputDurationTracker };\n`,
);
writeFileSync(
  join(stubDir, 'electron.ts'),
  `const dir = ${JSON.stringify(join(stubDir, 'userData'))};\nexport const app = { getName: () => 'probe', getVersion: () => '0', getPath: () => dir };\nexport const net = {};\nexport const BrowserWindow = class {};\nexport const dialog = {};\nexport const ipcMain = { handle: () => undefined };\n`,
);

const outfile = join(stubDir, 'bundle.mjs');
await build({
  entryPoints: [join(stubDir, 'entry.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  outfile,
  external: ['node:*'],
  plugins: [
    {
      name: 'stub',
      setup(b) {
        b.onResolve({ filter: /compatAudit$/ }, () => ({ path: join(stubDir, 'compatAudit.ts') }));
        b.onResolve({ filter: /^electron$/ }, () => ({ path: join(stubDir, 'electron.ts') }));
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

const { ClaudeAdapter, TurnOutputDurationTracker } = await import(pathToFileURL(outfile).href);

const cwd = mkdtempSync(join(tmpdir(), 'claude-turn-usage-cwd-'));
const tracker = new TurnOutputDurationTracker();
const ends = [];
const adapter = new ClaudeAdapter({ cwd, modelId: 'haiku', permissionMode: 'default' }, (e) => {
  // 与 SessionManager 同序：先喂 tracker（它给 turn.ended 补 outputDurationMs），再收账。
  const ev = tracker.observe(e);
  if (ev.type === 'turn.ended') ends.push(ev);
});
await adapter.start();

let failed = 0;
const assert = (cond, label) => {
  console.log(`  [${cond ? 'PASS' : 'FAIL'}] ${label}`);
  if (!cond) failed++;
};

console.log('\n===== 回合 1：让它跑一次工具（制造工具边界）=====');
await adapter.prompt('请用 Bash 工具执行 `echo probe-1`，然后只回复一个词：DONE');
console.log('===== 回合 2：只回一个词 =====');
await adapter.prompt('请只回复一个词：OK');

const [t1, t2] = ends;
const u1 = t1?.usage ?? {};
const u2 = t2?.usage ?? {};
const out2 = u2.outputTokens ?? 0;
const sum = (u1.outputTokens ?? 0) + out2;

console.log('\n 回合1 usage =', JSON.stringify(u1), 'oms =', t1?.outputDurationMs);
console.log(' 回合2 usage =', JSON.stringify(u2), 'oms =', t2?.outputDurationMs);

console.log('\n===== 判定 =====');
assert(ends.length === 2, `两回合各一条 turn.ended（实际 ${ends.length}）`);
assert(out2 > 0 && out2 < 200 && out2 < sum, `回合2 只含自身量（out=${out2}，回合1=${u1.outputTokens ?? 0}，和=${sum}）`);
assert((t2?.outputDurationMs ?? 0) > 0, `回合2 分母已测得（${t2?.outputDurationMs}ms）`);
// B：t/s 必须落在物理可信区间
const rate = out2 > 0 && t2?.outputDurationMs ? out2 / (t2.outputDurationMs / 1000) : NaN;
assert(Number.isFinite(rate) && rate > 0 && rate < 1000, `t/s 物理可信（${rate.toFixed(1)} t/s，分子 ${out2} / 分母 ${t2?.outputDurationMs}ms）`);
// 回合1 带工具：分母必须显著小于墙钟（工具时间不计入），但也不是毫秒级塌缩
const oms1 = t1?.outputDurationMs ?? 0;
assert(oms1 > 300, `回合1 分母未塌缩成毫秒级（${oms1}ms）`);

await adapter.dispose();
console.log(`\n[${failed ? 'FAIL' : 'OK'}] 失败断言 ${failed} 条`);
process.exit(failed ? 1 : 0);
