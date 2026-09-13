/**
 * probe-lan-relay.mjs — 内置 LAN relay 崩溃自愈机制端到端验证。
 *
 * 断言：
 *   A. 看门狗：RELAY_PARENT_PID 指向已死进程 → relay 5s 内自行退出（code 0）。
 *   B. 看门狗：RELAY_PARENT_PID 指向存活进程 → relay 保持运行。
 *   C. 孤儿回收：父进程已死的 relay 占用端口 → reclaimOrphanedRelay 杀掉并释放端口。
 *   D. 只读安全：真实运行中的 9190（健康实例，有 renderer）→ judgeHolder 判 healthy，不碰。
 *   E. 外部进程占用端口 → reclaim 判 foreign，绝不误杀。
 *   F. 僵尸实例：CyberSlots.exe 假主进程（无 renderer）持有的 relay → 复探确认后连树杀。
 *
 * 运行：node scripts/probe-lan-relay.mjs
 */
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import net from 'node:net';
import { build } from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const RELAY_DIR = join(ROOT, 'resources', 'relay-server');
const CERT = join(process.env.APPDATA, 'CyberSlots', 'remote-lan', 'cert.pem');
const KEY = join(process.env.APPDATA, 'CyberSlots', 'remote-lan', 'key.pem');
const SECRET = 'probe-secret-0123456789abcdef';
const PACKAGED_EXE = join(ROOT, 'dist', 'win-unpacked', 'CyberSlots.exe');

let failures = 0;
const ok = (cond, label) => {
  console.log(`${cond ? '  ✓' : '  ✗ FAIL'} ${label}`);
  if (!cond) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const children = new Set();

function spawnRelay(port, extraEnv = {}) {
  const child = spawn(process.execPath, [join(RELAY_DIR, 'relay.js')], {
    cwd: RELAY_DIR,
    env: {
      ...process.env,
      RELAY_HOST_SECRET: SECRET,
      RELAY_PORT: String(port),
      RELAY_TLS_CERT: CERT,
      RELAY_TLS_KEY: KEY,
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  child.stdoutText = '';
  child.stderrText = '';
  child.stdout.on('data', (d) => (child.stdoutText += d));
  child.stderr.on('data', (d) => (child.stderrText += d));
  children.add(child);
  child.on('exit', () => children.delete(child));
  return child;
}

function waitListen(port, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tryOnce = () => {
      const sock = net.connect(port, '127.0.0.1');
      sock.once('connect', () => {
        sock.destroy();
        resolve();
      });
      sock.once('error', () => {
        if (Date.now() > deadline) reject(new Error(`port ${port} not listening`));
        else setTimeout(tryOnce, 200);
      });
    };
    tryOnce();
  });
}

async function portFree(port) {
  return new Promise((resolve) => {
    const sock = net.connect(port, '127.0.0.1');
    sock.once('connect', () => {
      sock.destroy();
      resolve(false);
    });
    sock.once('error', () => resolve(true));
  });
}

// --- esbuild 打包被测模块（logger stub，同 probe-shadow-maint 模式） ---
const stubDir = mkdtempSync(join(tmpdir(), 'lanrelay-stub-'));
writeFileSync(
  join(stubDir, 'logger.ts'),
  `const push = (level) => (scope, msg, data) => console.log('   [log:' + level + ']', scope, msg, data ? JSON.stringify(data) : '');
export const log = { debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') };
`,
);
writeFileSync(
  join(stubDir, 'entry.ts'),
  `export { reclaimOrphanedRelay, judgeHolder, queryPortHolder } from ${JSON.stringify(
    join(ROOT, 'src/main/remote/lanRelayReclaim.ts').replace(/\\/g, '/'),
  )};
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
        b.onResolve({ filter: /log[\\/]logger$/ }, () => ({ path: join(stubDir, 'logger.ts') }));
      },
    },
  ],
});
const { reclaimOrphanedRelay, judgeHolder, queryPortHolder } = await import(pathToFileURL(outfile).href);

try {
  // A. 父死看门狗：先造一个「曾经存在但已退出」的 PID
  const dummy = spawn(process.execPath, ['-e', 'process.exit(0)']);
  await new Promise((r) => dummy.on('exit', r));
  const deadPid = dummy.pid;
  const a = spawnRelay(19991, { RELAY_PARENT_PID: String(deadPid) });
  const aExit = await Promise.race([new Promise((r) => a.on('exit', (code) => r(code))), sleep(12000).then(() => 'timeout')]);
  ok(aExit === 0, `A. 父进程已死 → relay 看门狗自杀（exit=${aExit}）`);
  ok(a.stdoutText.includes('parent gone'), 'A. 退出前打印 parent gone');

  // B. 父活看门狗：RELAY_PARENT_PID = 本 probe 进程
  const b = spawnRelay(19992, { RELAY_PARENT_PID: String(process.pid) });
  await waitListen(19992);
  await sleep(6500);
  ok(b.exitCode === null, 'B. 父进程存活 → relay 看门狗不动作，保持监听');
  b.kill();
  await new Promise((r) => b.on('exit', r));

  // C. 孤儿回收：经一次性中间进程 spawn，中间进程退出后 relay 成孤儿
  const orphanSpawner = join(stubDir, 'orphan-spawner.cjs');
  writeFileSync(
    orphanSpawner,
    `const { spawn } = require('child_process');
const c = spawn(process.execPath, [${JSON.stringify(join(RELAY_DIR, 'relay.js'))}], {
  cwd: ${JSON.stringify(RELAY_DIR)},
  env: { ...process.env, RELAY_HOST_SECRET: ${JSON.stringify(SECRET)}, RELAY_PORT: '19993',
    RELAY_TLS_CERT: ${JSON.stringify(CERT)}, RELAY_TLS_KEY: ${JSON.stringify(KEY)} },
  // detached:true —— Windows 默认 spawn 会被父进程 Job 对象连带杀死，造不出孤儿。
  stdio: 'ignore', windowsHide: true, detached: true,
});
c.unref();
console.log('orphan pid', c.pid);
setTimeout(() => process.exit(0), 400);
`,
  );
  execFileSync(process.execPath, [orphanSpawner], { stdio: 'pipe' });
  await waitListen(19993);
  await sleep(700); // 等中间进程死透
  const cResult = await reclaimOrphanedRelay(19993);
  ok(cResult === 'killed', `C. 孤儿 relay 被回收（result=${cResult}）`);
  ok(await portFree(19993), 'C. 端口已释放');

  // D. 只读安全：9190 是真实运行中的健康实例（有 renderer）→ 判 healthy，不动它
  const dHolder = await queryPortHolder(9190);
  if (dHolder) {
    const dVerdict = judgeHolder(dHolder, process.pid);
    ok(dVerdict === 'healthy', `D. 9190 健康实例判 healthy（verdict=${dVerdict}, renderers=${dHolder.parentRenderers}）`);
  } else {
    console.log('  - D. 9190 当前无监听（跳过）');
  }

  // E. 外部进程占用 → foreign，不误杀
  const foreign = spawn(process.execPath, ['-e', 'require("net").createServer().listen(19994, "0.0.0.0")'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  children.add(foreign);
  foreign.on('exit', () => children.delete(foreign));
  await waitListen(19994);
  const eResult = await reclaimOrphanedRelay(19994);
  ok(eResult === 'foreign', `E. 外部进程判 foreign（result=${eResult}）`);
  ok(foreign.exitCode === null, 'E. 外部进程未被误杀');
  foreign.kill();

  // F. 僵尸实例：打包 exe（ELECTRON_RUN_AS_NODE）当无 renderer 的假主进程，持有 relay
  const fakeMainScript = join(stubDir, 'fake-main.cjs');
  writeFileSync(
    fakeMainScript,
    `const { spawn } = require('child_process');
spawn(${JSON.stringify(PACKAGED_EXE)}, [${JSON.stringify(join(RELAY_DIR, 'relay.js'))}], {
  cwd: ${JSON.stringify(RELAY_DIR)},
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', RELAY_HOST_SECRET: ${JSON.stringify(SECRET)}, RELAY_PORT: '19995',
    RELAY_TLS_CERT: ${JSON.stringify(CERT)}, RELAY_TLS_KEY: ${JSON.stringify(KEY)} },
  stdio: 'ignore', windowsHide: true,
});
setInterval(() => {}, 60000);
`,
  );
  const fakeMain = spawn(PACKAGED_EXE, [fakeMainScript], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: 'ignore',
    windowsHide: true,
  });
  children.add(fakeMain);
  fakeMain.on('exit', () => children.delete(fakeMain));
  await waitListen(19995);
  const fStart = Date.now();
  const fResult = await reclaimOrphanedRelay(19995);
  ok(fResult === 'killed', `F. 僵尸实例 relay 被连树回收（result=${fResult}，耗时 ${((Date.now() - fStart) / 1000).toFixed(1)}s）`);
  await sleep(500);
  ok(fakeMain.exitCode !== null, 'F. 僵尸假主进程已被连树杀掉');
  ok(await portFree(19995), 'F. 端口已释放');
} finally {
  for (const c of children) {
    try {
      c.kill();
    } catch {}
  }
  rmSync(stubDir, { recursive: true, force: true });
}

console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
