/**
 * probe-claude-steer-e2e.mjs — ClaudeAdapter 原生 steer 的**端到端**验证（真 CLI 进程）。
 *
 * 与 `ClaudeAdapter.steer.test.ts` 的分工：单测直喂私有 handleLine（协议形状），本探针
 * 跑**真实 claude 子进程**，验证整条链路在真机协议下的行为：
 *   ① steer() 返回 true 且上行带 uuid；
 *   ② 工具执行中投递 → 同回合内 `steer.confirmed`（**本回合 result 之前**）→ 单条 turn.ended；
 *   ③ 纯文本回合投递 → 引擎另起回合（result 先到、confirmed 后到），不崩、不丢内容；
 *   ④ 无在途回合 / 无能力位时如实返回 false（降级路径）。
 *
 * 复用 `probe-claude-adapter.mjs` 的 esbuild harness（stub 掉 electron 依赖的 compatAudit）。
 * 运行：node scripts/probe-claude-steer-e2e.mjs
 */

import { build } from 'esbuild';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

const stubDir = mkdtempSync(join(tmpdir(), 'claude-steer-e2e-'));
const compatStub = join(stubDir, 'compatAudit.ts');
writeFileSync(
  compatStub,
  `export const compatAudit = { record: (...a: unknown[]) => { (globalThis as any).__compat?.push(a); } };\n`,
);
// electron stub：`@shared/*` 通配会拉进依赖 electron 的共享件（app.getPath 等），
// 探针跑在裸 Node 下，只需一个空壳让模块图构建通过。
const electronStub = join(stubDir, 'electron.ts');
writeFileSync(
  electronStub,
  `export const app = { getPath: () => ${JSON.stringify(stubDir)}, getName: () => 'probe', getVersion: () => '0.0.0', on: () => undefined, whenReady: async () => undefined };\nexport const ipcMain = { handle: () => undefined, on: () => undefined };\nexport const BrowserWindow = class {};\nexport default { app, ipcMain, BrowserWindow };\n`,
);

const entry = join(stubDir, 'entry.ts');
writeFileSync(
  entry,
  `
import { ClaudeAdapter } from ${JSON.stringify(join(ROOT, 'src/main/engine/claude/ClaudeAdapter.ts').replace(/\\/g, '/'))};
export { ClaudeAdapter };
`,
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
  alias: { '@shared': join(ROOT, 'src/shared') },
  plugins: [
    {
      name: 'stub-compat',
      setup(b) {
        b.onResolve({ filter: /compatAudit$/ }, () => ({ path: compatStub }));
        // `@shared/*` → 真实源码（通配，避免每新增一个共享件就要改探针：
        // probe-claude-adapter.mjs 只列了 types 一条，新增共享件后即构建失败）。
        b.onResolve({ filter: /^@shared\// }, (args) => ({
          path: join(ROOT, 'src/shared', args.path.slice('@shared/'.length) + '.ts'),
        }));
        b.onResolve({ filter: /^electron$/ }, () => ({ path: electronStub }));
      },
    },
  ],
  logLevel: 'warning',
});

const { ClaudeAdapter } = await import(pathToFileURL(outfile).href);

const CWD = mkdtempSync(join(tmpdir(), 'steer-e2e-cwd-'));
const MODEL = process.env.PROBE_MODEL ?? 'haiku';

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok, detail });
  console.log(`${ok ? '  ✓' : '  ✗'} ${name}${detail ? ' — ' + detail : ''}`);
};

function mkAdapter(events, tag) {
  const adapter = new ClaudeAdapter({ cwd: CWD, modelId: MODEL, permissionMode: 'yolo' }, (e) => {
    events.push({ t: Date.now(), e });
  });
  console.log(`[e2e] adapter 建立 (${tag})`);
  return adapter;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 等事件满足谓词，或超时。 */
async function waitFor(events, pred, timeoutMs, label) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (pred(events)) return true;
    await sleep(120);
  }
  console.log(`[e2e] 超时等待：${label}`);
  return false;
}

const of = (events, type) => events.filter((x) => x.e.type === type).map((x) => x.e);

// ------------------------------------------------------------------ ① 工具中 steer
async function caseToolSteer() {
  console.log('\n=== ① 工具执行中 steer（正例：同回合插话） ===');
  const events = [];
  const adapter = mkAdapter(events, 'tool-steer');
  await adapter.start();
  const turns = [];
  let steerOk = null;
  let steerAt = 0;
  let startedSeenAt = 0;
  let firstTurnEndedAt = 0;

  const origPush = events.push.bind(events);
  events.push = (x) => {
    if (x.e.type === 'turn.ended' && !firstTurnEndedAt) firstTurnEndedAt = Date.now();
    if (x.e.type === 'steer.confirmed' && !startedSeenAt) startedSeenAt = Date.now();
    return origPush(x);
  };

  const promptP = adapter.prompt(
    'You MUST use the Bash tool. Run exactly this with the Bash tool: `sleep 22`. Then tell me the current time.',
  );
  promptP.catch(() => undefined);

  // 等首个工具调用出现（= 工具正在执行），再插话。
  const toolUp = await waitFor(events, (ev) => of(ev, 'tool.upsert').length > 0, 60_000, '首个 tool.upsert');
  await sleep(2500); // 落在工具执行窗口内
  steerAt = Date.now();
  steerOk = await adapter.steer('Change of plan: reply with exactly PINEAPPLE and nothing else.', undefined, 'q-e2e-1');
  console.log(`[e2e] steer() → ${steerOk}`);

  await waitFor(events, (ev) => of(ev, 'turn.ended').length > 0, 120_000, '首回合 turn.ended');
  await sleep(2000);

  const conf = of(events, 'steer.confirmed');
  const ended = of(events, 'turn.ended');
  check('工具已开始执行（前置成立）', toolUp);
  check('steer() 返回 true（引擎接受注入）', steerOk === true);
  check('收到 steer.confirmed（模型真会看到）', conf.length >= 1, `count=${conf.length}`);
  check('确认的 messageId 回指队列项', conf[0]?.messageId === 'q-e2e-1', String(conf[0]?.messageId));
  check(
    '★ 确认早于本回合 result（= 真·同回合插话，非另起回合）',
    startedSeenAt > 0 && firstTurnEndedAt > 0 && startedSeenAt < firstTurnEndedAt,
    `confirmed@+${startedSeenAt - steerAt}ms, turnEnded@+${firstTurnEndedAt - steerAt}ms`,
  );
  check('回合正常收尾（end_turn）', ended.length >= 1, `ends=${ended.length}`);
  await adapter.dispose();
}

// ------------------------------------------------------------------ ② 空闲/无能力位降级
async function caseDegrade() {
  console.log('\n=== ② 降级路径（无在途回合 → false） ===');
  const events = [];
  const adapter = mkAdapter(events, 'degrade');
  await adapter.start();
  const idle = await adapter.steer('空闲时插话', undefined, 'q-idle');
  check('空闲（无在途回合）steer() → false（调用方走 FIFO 排队降级）', idle === false, `got=${idle}`);
  await adapter.dispose();
}

// ------------------------------------------------------------------ ③ 纯文本回合竞态
async function caseTextTurn() {
  console.log('\n=== ③ 纯文本回合 steer（引擎另起回合，不崩不丢） ===');
  const events = [];
  const adapter = mkAdapter(events, 'text-turn');
  await adapter.start();
  const promptP = adapter.prompt('Count slowly from 1 to 40, one number per line, no tools.');
  promptP.catch(() => undefined);
  // 等正文开始吐字再插话（纯文本窗口）。
  await waitFor(events, (ev) => of(ev, 'text.delta').length > 3, 60_000, '正文开写');
  const ok = await adapter.steer('Stop and reply with exactly PINEAPPLE.', undefined, 'q-e2e-3');
  console.log(`[e2e] steer() → ${ok}`);
  const settled = await waitFor(events, (ev) => of(ev, 'turn.ended').length >= 1, 120_000, '首回合收尾');
  // 关键：引擎为这条 steer 另起了一个回合（Q3 竞态）。等**第二条** turn.ended ——
  // 它证明该回合被本端按「注入回合」正常吸收（turn.started → turn.ended），
  // 而不是留下一个悬空回合把会话永久钉在 running。
  const secondSettled = await waitFor(events, (ev) => of(ev, 'turn.ended').length >= 2, 120_000, '第二回合收尾');
  await sleep(1500);
  const errs = of(events, 'error');
  const starts = of(events, 'turn.started');
  const ends = of(events, 'turn.ended');
  check('纯文本回合 steer() 被接受', ok === true);
  check('首回合正常收尾（无挂死）', settled);
  check(
    '★ 引擎另起的回合被正常吸收并收尾（不悬空钉死会话）',
    secondSettled,
    `turn.started=${starts.length} turn.ended=${ends.length}`,
  );
  check('无 error 事件（不崩）', errs.length === 0, `errors=${errs.length}`);
  check('内容未丢（正文有产出）', of(events, 'text.delta').length > 0);
  await adapter.dispose();
}

const cases = process.argv[2] === 'degrade' ? [caseDegrade] : [caseDegrade, caseToolSteer, caseTextTurn];
for (const c of cases) {
  try {
    await c();
  } catch (err) {
    console.error('[e2e] 用例抛错：', err);
    results.push({ name: `${c.name} 抛错`, ok: false, detail: String(err) });
  }
}

console.log('\n================ 汇总 ================');
for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.name}${r.detail ? ' — ' + r.detail : ''}`);
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length ? 1 : 0);
