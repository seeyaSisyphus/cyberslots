/**
 * probe-opencode-agent-config.mjs — opencode 共享 serve「子代理角色配置」真机探针
 *
 * 验证两件事（零模型成本：只起本地 serve + 读 /config，不发任何模型请求）：
 *   1. host 用 provider 当前值起 serve 时，OPENCODE_CONFIG_CONTENT 真的进了
 *      引擎：GET /config 能读回我们注入的 agent 条目；
 *   2. 配置被清空（用户把最后一个角色改回「跟随主模型」）后换代重启，
 *      **新进程不再带旧配置**：GET /config 里该 agent 条目消失。
 *
 * 第 2 条是回归点：旧实现 `if (next) this.subagentConfig = next` 会把旧值留在
 * 缓存里，换代后照样注入 —— 用户看到「重启了却没生效」。
 *
 * 手法：esbuild 打包**真实** src/main/engine/opencode/OpencodeServerHost.ts
 * （stub electron/logger，同 probe-shadow-maint.mjs 模式），起真实 `opencode
 * serve`（cwd 用临时 userData），真实 HTTP 读回配置。
 *
 * 用法: node scripts/probe-opencode-agent-config.mjs
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

let failures = 0;
const ok = (cond, label, detail) => {
  console.log(`${cond ? '  \u2713' : '  \u2717 FAIL'} ${label}`);
  if (detail !== undefined && !cond) console.log(`      ${detail}`);
  if (!cond) failures++;
};

const stubDir = mkdtempSync(join(tmpdir(), 'probe-oc-agent-stub-'));
const userData = mkdtempSync(join(tmpdir(), 'probe-oc-agent-data-'));
globalThis.__probeUserData = userData;
globalThis.__csLogs = [];
writeFileSync(join(stubDir, 'electron.ts'), 'export const app = { getPath: () => globalThis.__probeUserData };\n');
writeFileSync(
  join(stubDir, 'logger.ts'),
  `const push = (level) => (scope, msg, data) => globalThis.__csLogs.push({ level, scope, msg, data });\n` +
    `export const log = { debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') };\n`,
);
writeFileSync(
  join(stubDir, 'entry.ts'),
  `export { OpencodeServerHost } from ${JSON.stringify(join(ROOT, 'src/main/engine/opencode/OpencodeServerHost.ts').replace(/\\/g, '/'))};\n`,
);
// bundle 必须落在仓库内：external 的 undici 要在运行时用仓库 node_modules 解析。
const bundleDir = mkdtempSync(join(ROOT, '.probe-oc-agent-'));
const bundleFile = join(bundleDir, 'bundle.mjs');
// 兜底清理：import 阶段就崩（如 undici 打包问题）时 finally 还没建立，
// 临时目录会留在仓库里变成脏文件。
process.on('exit', () => {
  for (const dir of [bundleDir, userData, stubDir]) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});
await build({
  entryPoints: [join(stubDir, 'entry.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  outfile: bundleFile,
  // undici 是 CJS：打进 ESM 会在运行时炸（Dynamic require），保持外部依赖。
  external: ['node:*', 'undici'],
  plugins: [
    {
      name: 'stubs',
      setup(b) {
        b.onResolve({ filter: /^electron$/ }, () => ({ path: join(stubDir, 'electron.ts') }));
        b.onResolve({ filter: /log[\\/]logger$/ }, () => ({ path: join(stubDir, 'logger.ts') }));
      },
    },
  ],
  logLevel: 'warning',
});
const { OpencodeServerHost } = await import(pathToFileURL(bundleFile).href);

const SLUG = `cs-probe-${Math.random().toString(36).slice(2, 8)}`;
const agentContent = (marker) =>
  JSON.stringify({ agent: { [SLUG]: { description: marker, mode: 'subagent' } } });

const host = new OpencodeServerHost();
let cfg = { content: agentContent('probe-a'), key: 'k-a' };
host.setSubagentConfigProvider(() => cfg);

const readAgents = async () => {
  const res = await fetch(`${host.url}/config`, { headers: host.headers() });
  if (!res.ok) throw new Error(`GET /config -> ${res.status}`);
  const body = await res.json();
  return body?.agent ?? {};
};

try {
  // 第 1 代：注入我们的 agent
  const gen1 = host.gen;
  await host.ensure();
  const agents1 = await readAgents();
  ok(!!agents1[SLUG], '注入的 agent 条目真的进了引擎（GET /config 读回）', JSON.stringify(agents1[SLUG] ?? null));

  // 第 2 代：清空配置（改回跟随主模型）→ 换代重启
  cfg = undefined;
  host.stop();
  await host.ensure();
  const agents2 = await readAgents();
  ok(host.gen > gen1, '配置清空后 host 确实换了一代', `gen ${gen1} -> ${host.gen}`);
  ok(!agents2[SLUG], '换代后旧 agent 条目消失（清空真的落地，不再注入旧配置）', JSON.stringify(agents2[SLUG] ?? null));
} catch (err) {
  ok(false, '探针执行异常', err instanceof Error ? err.message : String(err));
} finally {
  host.stop();
  try {
    rmSync(userData, { recursive: true, force: true });
    rmSync(stubDir, { recursive: true, force: true });
    rmSync(bundleDir, { recursive: true, force: true });
  } catch {
    /* 临时目录清理失败不影响结论 */
  }
}

console.log(failures === 0 ? '\nPROBE OK' : `\nPROBE FAILED (${failures})`);
process.exit(failures === 0 ? 0 : 1);
