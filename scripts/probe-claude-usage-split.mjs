/**
 * probe-claude-usage-split.mjs — **真机端到端**验证 claude 回合账已含子代理用量
 * 且按模型分账（2026-09-21 修复的验收闸门）。
 *
 * 与 `probe-claude-subagent-usage.mjs`（裸协议、只证明 CLI 的帧语义）不同，本脚本
 * 用 esbuild 把**真实 ClaudeAdapter** 打包进来跑真机回合（同
 * `probe-claude-adapter.mjs` 的手法），断言的是**适配器出口**的
 * `turn.ended.usage`：
 *   ① 总量 = Σ modelUsage 各条目（含子代理那几次调用）；
 *   ② `byModel` 里看得到子代理模型（统计侧据此在「总计」里给它一行）；
 *   ③ Σ段 ≡ 总量（分账与总量不会互相矛盾）；
 *   ④ apiCalls ≥ 主线程轮数（子代理调用同样计费）；
 *   ⑤ `usage.update.used` 仍是主线程最后一次调用的上下文占用（不被 Σ 污染）。
 *
 * 运行：node scripts/probe-claude-usage-split.mjs [--model <主模型槽位>]
 * 退出码：0 = 全部断言通过；1 = 有断言失败。
 */
import { build } from 'esbuild';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const argv = process.argv.slice(2);
const argOf = (n) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : undefined;
};

// ---- 1. stub compatAudit（避开 electron app.getPath）并打包真实适配器
const stubDir = mkdtempSync(join(tmpdir(), 'claude-usage-split-'));
const compatStub = join(stubDir, 'compatAudit.ts');
writeFileSync(compatStub, `export const compatAudit = { record: (...a: unknown[]) => { (globalThis as any).__compat?.push(a); } };\n`);
const entry = join(stubDir, 'entry.ts');
writeFileSync(
  entry,
  `import { ClaudeAdapter } from ${JSON.stringify(join(ROOT, 'src/main/engine/claude/ClaudeAdapter.ts').replace(/\\/g, '/'))};\nexport { ClaudeAdapter };\n`,
);
// electron 在 node 下不可 require（CJS + fs）：换成最小 stub（只有 `app.getPath`，
// 供 claude 的习得窗口表落盘用）。
const electronStub = join(stubDir, 'electron.ts');
writeFileSync(
  electronStub,
  `const dir = ${JSON.stringify(join(stubDir, 'userData'))};\nexport const app = { getName: () => 'probe', getVersion: () => '0', getPath: () => dir };\nexport const net = {};\nexport const BrowserWindow = class {};\nexport const dialog = {};\nexport const ipcMain = { handle: () => undefined };\n`,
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
      name: 'stub-compat',
      setup(b) {
        b.onResolve({ filter: /compatAudit$/ }, () => ({ path: compatStub }));
        b.onResolve({ filter: /^electron$/ }, () => ({ path: electronStub }));
      },
    },
    {
      // `@shared/*` → src/shared/*（与 tsconfig paths 同口径；适配器现在 import 的
      // shared 模块不止 types，写死单个别名会随仓库演进失效 —— 这里按前缀解析）。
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

const { ClaudeAdapter } = await import(pathToFileURL(outfile).href);

const cwd = mkdtempSync(join(tmpdir(), 'claude-usage-split-cwd-'));
const events = [];
const sink = (e) => {
  events.push(e);
  if (e.type === 'turn.ended') console.log('  ⟶ turn.ended usage =', JSON.stringify(e.usage ?? {}));
  else if (e.type === 'usage.update') console.log(`  ⟶ usage.update used=${e.used} size=${e.size} cost=${e.costUsd ?? '-'}`);
  else if (e.type === 'tool.upsert' && e.toolKind === 'task') console.log(`  ⟶ task 卡 ${e.status} ${e.title ?? ''}`);
  else if (e.type === 'error') console.log('  ⟶ error', e.source, e.message.slice(0, 120));
};

let failed = 0;
const assert = (cond, label) => {
  console.log(`  [${cond ? 'PASS' : 'FAIL'}] ${label}`);
  if (!cond) failed++;
};

console.log('[cwd]', cwd);
const adapter = new ClaudeAdapter({ cwd, modelId: argOf('--model') ?? 'haiku', permissionMode: 'default' }, sink);
await adapter.start();

console.log('\n===== 真机回合：强制一次 Agent（子代理）调用 =====');
await adapter.prompt(
  '请只调用一次 Agent 工具（subagent_type: "Explore"，run_in_background: false），其 prompt 为：' +
    `"列出 ${cwd} 目录下的文件名并数一数有几个，不要读文件内容"。` +
    ' Agent 返回后只回复一个词 DONE，不要再调用任何其它工具。',
);

const ended = [...events].reverse().find((e) => e.type === 'turn.ended');
const u = ended?.usage ?? {};
const segs = u.byModel ?? [];
const sumIn = segs.reduce((a, s) => a + s.inputTokens, 0);
const sumOut = segs.reduce((a, s) => a + s.outputTokens, 0);
const ups = events.filter((e) => e.type === 'usage.update');
const lastUsed = ups.length ? ups[ups.length - 1].used : undefined;

console.log('\n===== 判定 =====');
console.log('  usage     =', JSON.stringify(u));
console.log('  byModel   =', JSON.stringify(segs));
console.log('  usage.update.used(末次) =', lastUsed);

assert(ended?.stopReason === 'end_turn', `回合正常收尾 (实际=${ended?.stopReason})`);
assert((u.inputTokens ?? 0) > 0, '回合上行 token > 0');
if (segs.length >= 2) {
  assert(sumIn === u.inputTokens && sumOut === u.outputTokens, `Σ段 ≡ 总量 (Σin=${sumIn} vs in=${u.inputTokens})`);
  assert(new Set(segs.map((s) => s.model)).size >= 2, `分账含 ≥2 个模型（子代理模型在列）: ${segs.map((s) => s.model).join(' | ')}`);
  assert(segs.some((s) => s.model !== segs[0].model && (s.calls ?? 0) > 0), '子代理那段带自己的调用次数');
  assert((u.apiCalls ?? 0) >= 2, `apiCalls 计入子代理调用 (${u.apiCalls})`);
} else {
  assert(false, `本回合没跑出多模型分账（segs=${JSON.stringify(segs)}）—— 子代理可能没被调用，重跑或换主模型槽位`);
}
if (lastUsed != null) {
  assert(lastUsed < (u.inputTokens ?? 0), `usage.update.used(${lastUsed}) < 回合总量(${u.inputTokens}) —— ContextRing 未被分账污染`);
}
assert((u.cachedInputTokens ?? 0) <= (u.inputTokens ?? 0), 'cached 是 input 的子集（口径归一）');

await adapter.dispose();
console.log(`\n[${failed ? 'FAIL' : 'OK'}] 失败断言 ${failed} 条`);
process.exit(failed ? 1 : 0);
