/**
 * probe-engine-cli-update.mjs — **真机验证**引擎 CLI 版本检测与升级锚定。
 *
 * 为什么必须真机跑：锚定判定（「本程序实际在用的那一份」是不是 npm 全局根里的那一份）
 * 完全取决于这台机器的 npm 布局 —— 多个 prefix、pnpm global、nvm、PATH shim 都是真实
 * 存在的形态，单测只能钉住纯函数分支。本探针把真实源码 bundle 起来，对**本机实况**
 * 断言：
 *   ① 每个**纳入管理的**引擎都能解析出当前 CLI 形态，且 current 版本读得到；
 *   ② 锚定结果（prefix/package/packageRoot）与 `npm prefix -g` 的关系被如实判定；
 *   ③ latest 查询走本机 npm registry（镜像用户不能看到假「可更新」）；
 *   ④ 升级计划里的 `prefix` 确实是该包所在 npm 全局根（即 --prefix 会命中同一处）；
 *   ⑤ 不纳入的引擎（dsh 未发稳定版 / antigravity 原生冻结）**不出现在**计划表里。
 *
 * 注：dsh 曾被纳入后又移除（上游未发稳定版 + 常以源码树运行），本探针据此断言它
 * 不在 `computeAllEngineCliPlans` 的产出中 —— 防止日后误加回来。
 *
 * 用法：node scripts/probe-engine-cli-update.mjs
 * 退出码：0 = 全部通过；1 = 有断言失败。
 */
import { build } from 'esbuild';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

const stubDir = mkdtempSync(join(tmpdir(), 'engine-cli-update-probe-'));
// electron 在 node 下不可 require：最小 stub（引擎解析器只经 npmGlobal / logger 触到 app）。
const electronStub = join(stubDir, 'electron.ts');
writeFileSync(
  electronStub,
  `const dir = ${JSON.stringify(join(stubDir, 'userData'))};\nexport const app = { getName: () => 'probe', getVersion: () => '0', getPath: () => dir };\nexport const net = {};\nexport const BrowserWindow = class {};\nexport const dialog = {};\nexport const ipcMain = { handle: () => undefined };\n`,
);
const entry = join(stubDir, 'entry.ts');
writeFileSync(
  entry,
  [
    `export { computeAllEngineCliPlans, computeEngineCliPlan, npmRegistryForProbe, npmGlobalPrefixForProbe } from ${JSON.stringify(join(ROOT, 'src/main/engine/engineCliUpdate.ts').replace(/\\/g, '/'))};`,
    `export { npmNodeModulesRoots, compareVersions } from ${JSON.stringify(join(ROOT, 'src/main/engine/npmGlobal.ts').replace(/\\/g, '/'))};`,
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
    { name: 'stubs', setup(b) { b.onResolve({ filter: /^electron$/ }, () => ({ path: electronStub })); } },
    {
      name: 'shared-alias',
      setup(b) {
        b.onResolve({ filter: /^@shared\// }, (args) => {
          const name = args.path.replace('@shared/', '');
          return { path: join(ROOT, 'src/shared', name.endsWith('.ts') ? name : `${name}.ts`) };
        });
      },
    },
  ],
  logLevel: 'error',
});

const mod = await import(pathToFileURL(outfile).href);

let pass = 0;
let fail = 0;
const ok = (label, cond, detail = '') => {
  if (cond) {
    pass++;
    console.log(`  [PASS] ${label}`);
  } else {
    fail++;
    console.log(`  [FAIL] ${label}${detail ? ` — ${detail}` : ''}`);
  }
};

// 本机真实 npm prefix（探针自算，与被测代码的缓存实现互相独立）。
const npmPrefixRaw = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['prefix', '-g'], {
  shell: process.platform === 'win32',
  encoding: 'utf8',
  windowsHide: true,
});
const npmPrefix = (npmPrefixRaw.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
const norm = (p) => String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

console.log('\n=== 本机 npm 布局 ===');
console.log(`  npm prefix -g : ${npmPrefix}`);
console.log(`  registry      : ${mod.npmRegistryForProbe()}`);
console.log(`  npm 全局根数  : ${mod.npmNodeModulesRoots().length}`);

const settings = {
  engineOrder: ['kimi', 'codex', 'opencode', 'omp', 'claude', 'dsh', 'antigravity'],
  claudeCliPath: '',
  dshCliPath: '',
  dshSourceDir: '',
};

console.log('\n=== ① 计划计算（真实解析 + registry 查询）===');
// 真实当前版本：直接读本机 npm 全局包 package.json（与本程序快照同源但独立取数）。
const { readFileSync: readF, existsSync: existsF } = await import('node:fs');
const npmRoots = mod.npmNodeModulesRoots();
const readLocalVersion = (pkg) => {
  for (const root of npmRoots) {
    const pj = join(root, ...pkg.split('/'), 'package.json');
    if (!existsF(pj)) continue;
    try {
      return JSON.parse(readF(pj, 'utf8')).version;
    } catch {
      /* 忽略损坏包 */
    }
  }
  return undefined;
};
const localVersions = {
  kimi: readLocalVersion('@moonshot-ai/kimi-code'),
  codex: readLocalVersion('@openai/codex'),
  opencode: readLocalVersion('@opencode/cli') ?? readLocalVersion('opencode-ai'),
  omp: readLocalVersion('@oh-my-pi/pi-coding-agent'),
  claude: readLocalVersion('@anthropic-ai/claude-code'),
};
console.log('  本机 npm 全局包版本:', JSON.stringify(localVersions));

const infos = await mod.computeAllEngineCliPlans(settings, localVersions, false);
for (const info of infos) {
  console.log(
    `  ${info.engine.padEnd(12)} state=${String(info.state).padEnd(14)} channel=${String(info.channel).padEnd(13)} ` +
      `current=${info.current ?? '-'} latest=${info.latest ?? '-'} pkg=${info.package ?? '-'}`,
  );
}
// 纳入管理的 5 个 + antigravity（原生，恒 unmanaged 占位）＝ 6 条；dsh 刻意不在其中。
ok('条目数 = 6（5 个可管理 + antigravity 原生占位）', infos.length === 6, `got ${infos.length}`);
ok('dsh **不在**计划表里（未发稳定版，跳过）', !infos.some((i) => i.engine === 'dsh'));
for (const engine of ['kimi', 'codex', 'opencode', 'claude']) {
  const info = infos.find((i) => i.engine === engine);
  ok(
    `${engine} 渠道已识别（npm / 原生 / PATH）`,
    ['npm', 'npm-bun', 'native', 'path'].includes(info?.channel),
    JSON.stringify(info),
  );
  // 有 npm 锚点时渠道必须是 npm 家族；否则说明锚定与渠道判定分叉。
  if (info?.anchorRoot) {
    ok(
      `${engine} 有 npm 锚点时渠道为 npm 家族`,
      info.channel === 'npm' || info.channel === 'npm-bun',
      `channel=${info.channel} anchorRoot=${info.anchorRoot}`,
    );
  }
}
ok(
  'antigravity 判 unmanaged（原生安装，冻结不升级）',
  infos.find((i) => i.engine === 'antigravity')?.state === 'unmanaged',
  JSON.stringify(infos.find((i) => i.engine === 'antigravity')),
);

console.log('\n=== ② 锚定正确性（升级只动 npm 全局根里的那一份）===');
for (const info of infos) {
  if (!info.anchorRoot) continue;
  const isGlobal = norm(info.anchorRoot) === norm(npmPrefix);
  console.log(
    `  ${info.engine.padEnd(12)} anchorRoot=${info.anchorRoot}  ${isGlobal ? '(= npm prefix -g)' : '(非 npm 全局根 → 应判 unmanaged)'}`,
  );
  if (isGlobal) {
    ok(`${info.engine}: 锚定到 npm 全局根时应可升级或已最新（不是 unmanaged）`, info.state !== 'unmanaged', `state=${info.state}`);
    ok(`${info.engine}: 锚定路径在锚定根之下`, norm(info.anchorEntry ?? '').startsWith(norm(info.anchorRoot)));
  } else {
    ok(`${info.engine}: 锚定到非 npm 全局根时必须判 unmanaged`, info.state === 'unmanaged', `state=${info.state}`);
  }
}

console.log('\n=== ③ registry 与本机同源（镜像用户不能看到假可更新）===');
const npmRegistryRaw = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['config', 'get', 'registry'], {
  shell: process.platform === 'win32',
  encoding: 'utf8',
  windowsHide: true,
});
const npmRegistry = (npmRegistryRaw.stdout ?? '').trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
ok('探测到的 registry 与本机 npm 配置一致', norm(mod.npmRegistryForProbe()) === norm(npmRegistry), `${mod.npmRegistryForProbe()} vs ${npmRegistry}`);

console.log('\n=== ④ 升级计划：npm 锚定同一处 / self 委托更新器 ===');
const withPlan = [];
for (const engine of ['kimi', 'codex', 'opencode', 'omp', 'claude']) {
  const { info, plan } = await mod.computeEngineCliPlan({
    engine,
    settings,
    currentVersion: localVersions[engine],
    force: true,
  });
  if (plan) withPlan.push({ info, plan });
}
for (const { info, plan } of withPlan) {
  console.log(
    `  ${plan.engine.padEnd(12)} method=${plan.method} ${plan.from ?? '?'} → ${plan.to ?? '(updater decides)'}   ` +
      `prefix=${plan.prefix ?? '-'}`,
  );
  if (plan.method === 'self') {
    ok(`${plan.engine}: self 计划带展示命令`, typeof plan.command === 'string' && plan.command.length > 0, plan.command);
    ok(`${plan.engine}: self 计划不伪造 npm prefix`, plan.prefix === undefined, plan.prefix);
    ok(`${plan.engine}: info.updateMethod 为 self`, info.updateMethod === 'self', info.updateMethod);
    ok(`${plan.engine}: self 目标以更新器为准（不要求 registry latest）`, info.latest === plan.to || plan.to === undefined, `latest=${info.latest} to=${plan.to}`);
  } else {
    ok(`${plan.engine}: npm 计划带 prefix/packageRoot`, !!plan.prefix && !!plan.packageRoot, JSON.stringify(plan));
    ok(`${plan.engine}: plan.prefix 即 npm 全局根`, norm(plan.prefix) === norm(npmPrefix), plan.prefix);
    ok(`${plan.engine}: packageRoot 在 prefix 之下`, norm(plan.packageRoot).startsWith(norm(plan.prefix)));
    ok(`${plan.engine}: 包根真实存在`, !!plan.packageRoot && existsSync(plan.packageRoot), plan.packageRoot);
    ok(`${plan.engine}: 展示命令带 --prefix`, plan.command.includes('--prefix'));
  }
}
console.log(`  （${withPlan.length} 个引擎当前可升级；未列出的表示已最新或不可升级）`);

console.log('\n=== ⑤ 不纳入的引擎 ===');
// dsh：未发稳定版 + 常以源码树运行 → 即使配了源码树、即使 npm 上有 rc，也不出计划。
const dshPlan = await mod.computeEngineCliPlan({
  engine: 'dsh',
  settings: { ...settings, dshSourceDir: ROOT },
  currentVersion: '0.1.1',
  force: true,
});
ok(
  'dsh 完全不参与本功能（不给计划，也不打 registry）',
  dshPlan.info.state === 'unmanaged' && !dshPlan.plan && dshPlan.info.reason?.includes('不代为升级'),
  JSON.stringify(dshPlan.info),
);
// antigravity：原生安装 + 冻结（原因文案与 dsh 区分）。
const agyPlan = await mod.computeEngineCliPlan({ engine: 'antigravity', settings, currentVersion: '1.0.0', force: true });
ok('antigravity 判 unmanaged/native 且不给计划', agyPlan.info.state === 'unmanaged' && agyPlan.info.channel === 'native' && !agyPlan.plan);

console.log('\n=== ⑥ 版本比较口径（抢先通道不得误报可更新）===');
const cv = mod.compareVersions;
if (cv) {
  ok('2.1.286 > 2.1.274', cv('2.1.286', '2.1.274') > 0);
  ok('稳定版 > 预发布（2.1.1 > 2.1.1-rc.2）', cv('2.1.1', '2.1.1-rc.2') > 0);
  ok('相同版本 = 0', cv('1.2.3', '1.2.3') === 0);
} else {
  console.log('  [SKIP] compareVersions 未导出，跳过（由单测覆盖）');
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
