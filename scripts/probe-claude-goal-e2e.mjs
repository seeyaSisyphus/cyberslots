// goal 冒烟：真实 ClaudeAdapter + 真实 ccode（esbuild + stub）
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let failures = 0;
const ok = (c, l) => { console.log(`${c ? '  ✓' : '  ✗ FAIL'} ${l}`); if (!c) failures++; };
const stubDir = mkdtempSync(join(tmpdir(), 'gs-'));
globalThis.__probeUserData = mkdtempSync(join(tmpdir(), 'gs-ud-'));
writeFileSync(join(stubDir, 'electron.ts'), `export const app = { getPath: () => globalThis.__probeUserData };\n`);
writeFileSync(join(stubDir, 'logger.ts'), `const p=()=>()=>{};\nexport const log={debug:p(),info:p(),warn:p(),error:p()};\n`);
writeFileSync(join(stubDir, 'entry.ts'), `export { ClaudeAdapter } from ${JSON.stringify(join(ROOT, 'src/main/engine/claude/ClaudeAdapter.ts').replace(/\\\\/g, '/'))};\n`);
await build({
  entryPoints: [join(stubDir, 'entry.ts')], bundle: true, format: 'esm', platform: 'node', target: 'node20',
  outfile: join(stubDir, 'bundle.mjs'), external: ['node:*'], logLevel: 'silent',
  plugins: [{ name: 'stubs', setup(b) {
    b.onResolve({ filter: /^electron$/ }, () => ({ path: join(stubDir, 'electron.ts') }));
    b.onResolve({ filter: /^@shared\// }, (a) => ({ path: join(ROOT, 'src/shared', a.path.slice(8) + '.ts') }));
    b.onResolve({ filter: /log[\\/]logger$/ }, () => ({ path: join(stubDir, 'logger.ts') }));
  } }],
});
const { ClaudeAdapter } = await import(pathToFileURL(join(stubDir, 'bundle.mjs')).href);
const events = [];
const adapter = new ClaudeAdapter({
  cwd: mkdtempSync(join(tmpdir(), 'gs-cwd-')),
  modelId: 'minimax-m3[1M]', permissionMode: 'yolo', cliEntry: 'ccode', turnTimeoutMin: 0,
}, (e) => events.push(e));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (pred, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (pred()) return true; await wait(200); } return false; };
await adapter.start();
console.log('started');
const t0 = Date.now();
await adapter.setGoal('向用户问好并说一句话');
console.log(`setGoal resolved in ${Date.now() - t0}ms`);
ok(Date.now() - t0 < 8000, '① setGoal 被 init 认领（非 8s 超时失败）');
ok(events.some((e) => e.type === 'turn.started'), '②a turn.started 发出');
ok(events.some((e) => e.type === 'session.status' && e.status === 'running'), '②b running 状态发出');
await until(() => events.some((e) => e.type === 'turn.ended'), 60000);
const deltas = events.filter((e) => e.type === 'text.delta').map((e) => e.text).join('');
ok(deltas.trim().length > 0, `②c 首回合正文流式可见（"${deltas.trim().slice(0, 40)}"）`);
ok(events.find((e) => e.type === 'turn.ended')?.showStats === true, '②d turn.ended showStats=true');
ok(events.some((e) => e.type === 'system.notice' && /Stop hook/.test(e.text ?? '')), '③ stop-hook-error 公告 surface');
console.log('等待完成推断窗口（30s+）…');
ok(await until(() => events.some((e) => e.type === 'goal.update' && e.goal?.status === 'blocked'), 45000), '④ stop-hook 报错 + 静默超时 → 推断 blocked');
await adapter.controlGoal('clear');
ok(events.some((e) => e.type === 'goal.update' && e.goal === null), '⑤ clear → goal.update null');
await adapter.dispose();
console.log(failures === 0 ? '\nSMOKE PASS' : `\nSMOKE FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
