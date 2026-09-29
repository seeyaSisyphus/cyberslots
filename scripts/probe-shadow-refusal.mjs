/**
 * probe-shadow-refusal.mjs — 影子 git 判拒链路端到端验证（真实 ShadowGit + ChangeTracker，
 * esbuild 打包 + stub electron/logger，同 probe-shadow-maint.mjs 模式）。
 *
 * 验证的是本特性的**核心不变量**：判拒是工作区级能力状态，经回调链上抛一次，
 * 且不落消息流（历史事故：写成系统公告后每次启动重刷）。
 *
 * 断言：
 *   A. 容量闸门判拒 → onRefused 回调携带 root + 完整判拒对象（reason/files/bytes）；
 *   B. 同一 root 再次 ensure（命中拒绝态）→ 回调**再次**触发（上层按 root 去重广播，
 *      去重责任不在 ShadowGit —— 这条钉住分工，防有人把去重塞进底层导致状态变化丢失）；
 *   C. ChangeTracker 把 ShadowGit 回调原样上抛给 SessionManager 注入的 onShadowRefused；
 *   D. 判拒后 refusalReason(root) 可读（渲染层补拉的同一真源）；
 *   E. 历史遗留系统公告判定：本程序产出的两种前缀命中、正常系统公告不误伤。
 *
 * 运行：node scripts/probe-shadow-refusal.mjs
 */
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
let failures = 0;
const ok = (cond, label) => {
  console.log(`${cond ? '  ✓' : '  ✗ FAIL'} ${label}`);
  if (!cond) failures++;
};

const stubDir = mkdtempSync(join(tmpdir(), 'sr-stub-'));
const userData = mkdtempSync(join(tmpdir(), 'sr-userdata-'));
globalThis.__probeUserData = userData;
globalThis.__csLogs = [];
writeFileSync(join(stubDir, 'electron.ts'), `export const app = { getPath: () => globalThis.__probeUserData };\n`);
writeFileSync(
  join(stubDir, 'logger.ts'),
  `const push = (level) => (scope, msg, data) => globalThis.__csLogs.push({ level, scope, msg, data });
export const log = { debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') };
`,
);
const src = (rel) => JSON.stringify(join(ROOT, rel).replace(/\\/g, '/'));
writeFileSync(
  join(stubDir, 'entry.ts'),
  `export { ShadowGit } from ${src('src/main/engine/shadowGit.ts')};
export { ChangeTracker } from ${src('src/main/engine/changeTracker.ts')};
export { isLegacyShadowRefusalNote } from ${src('src/shared/shadowGitNotice.ts')};
export { shadowRefusalSignature } from ${src('src/shared/shadowGitNotice.ts')};
`,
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
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: join(stubDir, 'electron.ts') }));
        b.onResolve({ filter: /log[\\/]logger$/ }, () => ({ path: join(stubDir, 'logger.ts') }));
        // 仓库用 `@shared/*` 路径别名（tsconfig.base.json paths）；esbuild 不读 tsconfig，
        // 这里手工解析到 src/shared/*。
        b.onResolve({ filter: /^@shared\// }, (args) => ({
          path: join(ROOT, 'src', 'shared', `${args.path.slice('@shared/'.length)}.ts`),
        }));
      },
    },
  ],
});
const mod = await import(pathToFileURL(outfile).href);
const { ShadowGit, ChangeTracker, isLegacyShadowRefusalNote, shadowRefusalSignature } = mod;

const loose = { maxFiles: 1_000, maxBytes: 1024 ** 3, minFreeBytes: 0, maxRepoBytes: 0, allowDriveRoot: true };
const root = join(userData, 'worktree');
mkdirSync(root, { recursive: true });
for (const f of ['a.ts', 'b.ts', 'c.ts', 'd.ts']) writeFileSync(join(root, f), 'x\n');

console.log('A. 容量闸门判拒 → 回调携带完整判拒对象');
const shadow = new ShadowGit();
shadow.limits = { ...loose, maxFiles: 2 };
const seen = [];
shadow.onRefused = (r, refusal) => seen.push({ r, refusal });
ok((await shadow.snapshot(root)) === null, '超阈值 root 快照返回 null（不产出 hash）');
ok(seen.length === 1, 'onRefused 触发一次');
ok(seen[0]?.r === root, '回调携带判拒 root');
ok(seen[0]?.refusal?.reason === 'too-large', 'reason = too-large');
ok(seen[0]?.refusal?.files > 2, `files 报实测规模（${seen[0]?.refusal?.files} > 2）`);
ok(typeof seen[0]?.refusal?.bytes === 'number', 'bytes 一并上报');

console.log('B. 拒绝态再次 ensure → 回调再次触发（去重责任在上层）');
await shadow.snapshot(root);
ok(seen.length === 2, '命中拒绝态仍触发回调（上层按 root 去重，防状态变化丢失）');

console.log('C. ChangeTracker 原样上抛给注入的 onShadowRefused');
const tracker = new ChangeTracker();
tracker.setLimits({ ...loose, maxFiles: 2 });
const upstream = [];
tracker.onShadowRefused = (r, refusal) => upstream.push({ r, refusal });
// 走 ChangeTracker 的真实入口：回合开始拍基线（首个回合同时固化为基线）。
await tracker.onTurnStart('s-probe', root);
ok(upstream.length >= 1, `ChangeTracker 上抛判拒（${upstream.length} 次）`);
ok(upstream[0]?.r === root, '上抛携带同一 root');
ok(upstream[0]?.refusal?.reason === 'too-large', '上抛携带同一 reason');

console.log('D. refusalReason 可读（渲染层补拉的同一真源）');
const reason = shadow.refusalReason(root);
ok(reason?.reason === 'too-large', 'refusalReason 返回判拒对象');
ok(shadow.refusalReason(join(userData, 'never-seen')) === null, '未探测 root 返回 null（不误报）');

console.log('E. 历史遗留系统公告判定');
ok(isLegacyShadowRefusalNote('⚠️ 影子 git（改动回退底座）已对本工作区停用：x'), '中文历史前缀命中');
ok(isLegacyShadowRefusalNote('⚠️ Shadow git (change-revert safety net) is disabled for this workspace'), '英文历史前缀命中');
ok(!isLegacyShadowRefusalNote('后台任务已完成：跑测试'), '正常系统公告不误伤');
ok(!isLegacyShadowRefusalNote('本工作区已停用改动回退（工作区是盘符根目录）'), '新行条文案（非历史公告）不被剥离');

console.log('F. 签名口径（关闭记忆的身份键）');
ok(
  shadowRefusalSignature({ reason: 'too-large', files: 1, bytes: 2 }) === 'too-large:1:2',
  '签名 = reason:files:bytes（规模变化即新状态）',
);

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
