/**
 * probe-kimi-secondary-model.mjs — kimi web「统一子代理模型」真机探针
 *
 * 验证两件事（零 API 成本：全程不发模型请求，只做 server 配置读写）：
 *   1. KapServerHost.start() 真的把 kimi 统一子代理模型 POST 进了本机 kimi web
 *      （POST /api/v1/config { secondary_model }），server 侧 GET /api/v1/config
 *      能读回我们的值；
 *   2. 「stop() → 再 ensure()/start()」换代路径后 server 上是**新**值
 *      （证明配置由换代重启 + 新实例 PATCH 落地，不是只在内存里换个 key）。
 *
 * 手法：esbuild 打包**真实** src/main/engine/kimi/KapServerHost.ts（stub
 * electron / logger，同 probe-shadow-maint.mjs 模式），跑真实 `kimi web`
 * 进程 + 真实 HTTP。server home 用 %TEMP% 隔离目录（KIMI_CODE_HOME），
 * 不碰用户 ~/.kimi-code 配置，也不会采纳用户正在跑的外来实例
 * （外来实例按设计跳过 PATCH，会让本探针假阴性）。
 *
 * server 侧契约（kimi-code 0.40.x 打包产物实测）：
 *   · 端口/实例发现：<home>/server/instances/<serverId>.json + <home>/server.token
 *   · 鉴权：Authorization: Bearer <token>
 *   · 健康检查：GET /api/v1/healthz
 *   · 配置写：POST /api/v1/config，body { secondary_model: {default_model, models} 或 {default_model, force} }
 *   · 配置读：GET /api/v1/config → data.secondary_model
 *
 * 用法: node scripts/probe-kimi-secondary-model.mjs
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const ok = (cond, label, detail) => {
  console.log(`${cond ? '  \u2713' : '  \u2717 FAIL'} ${label}`);
  if (detail !== undefined && !cond) console.log(`      ${detail}`);
  if (!cond) failures++;
};

const withTimeout = (promise, ms, tag) =>
  Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`${tag} timed out after ${ms}ms`)), ms)),
  ]);

// ---------- 1) esbuild 打包真实 KapServerHost（stub electron / logger） ----------
const stubDir = mkdtempSync(join(tmpdir(), 'probe-kimi-secondary-stub-'));
globalThis.__csLogs = [];
writeFileSync(join(stubDir, 'electron.ts'), 'export const app = { getPath: () => globalThis.__probeUserData ?? "" };\n');
writeFileSync(
  join(stubDir, 'logger.ts'),
  `const push = (level) => (scope, msg, data) => globalThis.__csLogs.push({ level, scope, msg, data });\n` +
    `export const log = { debug: push('debug'), info: push('info'), warn: push('warn'), error: push('error') };\n`,
);
writeFileSync(
  join(stubDir, 'entry.ts'),
  `export { KapServerHost } from ${JSON.stringify(join(ROOT, 'src/main/engine/kimi/KapServerHost.ts').replace(/\\/g, '/'))};\n`,
);
const bundleFile = join(stubDir, 'bundle.mjs');
await build({
  entryPoints: [join(stubDir, 'entry.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node20',
  outfile: bundleFile,
  external: ['node:*'],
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
const { KapServerHost } = await import(pathToFileURL(bundleFile).href);

// 包裹全局 fetch：记录打包后真实宿主自身发出的 HTTP 调用（GET /healthz、POST /config 等）
const hostHttp = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const res = await realFetch(url, init);
  let code;
  if ((init?.method ?? 'GET') !== 'GET') {
    try {
      code = (await res.clone().json())?.code;
    } catch {
      /* 非 JSON 响应 */
    }
  }
  hostHttp.push(`${init?.method ?? 'GET'} ${String(url)} -> ${res.status}${code === undefined ? '' : ` code=${code}`}`);
  return res;
};

// ---------- 2) 隔离 home + HTTP / 注册表 / toml 小工具 ----------
const home = mkdtempSync(join(tmpdir(), 'probe-kimi-secondary-home-'));

const MODEL_A = 'probe-secondary-alpha';
const MODEL_B = 'probe-secondary-beta';
// 与 SessionManager.kimiSecondaryModelConfig 的两种 payload 形态一致：
const payloadPool = (model) => ({ default_model: model, models: { [model]: '' } });
const payloadForce = (model) => ({ default_model: model, force: true });

async function api(info, path, init) {
  const res = await realFetch(`${info.origin}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${info.token}`, ...(init?.headers ?? {}) },
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    /* 非 JSON（如代理错误页）保留原文 */
  }
  return { status: res.status, json, text };
}

async function readSecondary(info) {
  const r = await api(info, '/api/v1/config');
  const sec = r.json?.data?.secondary_model;
  // server 读回的 section 内层键可能是 camelCase（defaultModel）或 snake_case，两种都归一
  return {
    raw: sec,
    defaultModel: sec?.default_model ?? sec?.defaultModel,
    model: sec?.model,
    force: sec?.force,
    models: sec?.models,
    status: r.status,
    code: r.json?.code,
  };
}

/** 从隔离 home 的实例注册表读存活的 pid（与 KapServerHost.scanLiveInstance 同口径）。 */
function liveInstancePid(dir) {
  const regDir = join(dir, 'server', 'instances');
  let names = [];
  try {
    names = readdirSync(regDir);
  } catch {
    return undefined;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const doc = JSON.parse(readFileSync(join(regDir, name), 'utf8'));
      const pid = Number(doc.pid ?? 0);
      if (pid > 0) {
        try {
          process.kill(pid, 0);
          return pid;
        } catch {
          /* 死 pid，跳过 */
        }
      }
    } catch {
      /* 坏文件跳过 */
    }
  }
  return undefined;
}

function tomlSection(text, name) {
  const out = [];
  let inSec = false;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) {
      inSec = line.trim() === `[${name}]` || line.trim().startsWith(`[${name}.`);
      if (inSec) out.push(line);
      continue;
    }
    if (inSec) out.push(line);
  }
  return out.join('\n').trim();
}

function secondaryToml() {
  try {
    return tomlSection(readFileSync(join(home, 'config.toml'), 'utf8'), 'secondary_model');
  } catch (e) {
    return `(config.toml 读取失败: ${e?.message ?? e})`;
  }
}

async function waitPidDead(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    if (Date.now() > deadline) return false;
    await sleep(250);
  }
}

// ---------- 3) 主流程 ----------
const host = new KapServerHost();
let cfg = { key: JSON.stringify({ model: MODEL_A, force: false }), payload: payloadPool(MODEL_A) };
host.setSecondaryModelProvider(() => cfg);

let pid1;
let pid2;
console.log(`# 隔离 KIMI_CODE_HOME = ${home}`);
console.log('# 真实 kimi web 子进程由 KapServerHost 自行 resolveKimiCli + spawn（端口由 kap-server 自选并写实例注册表）');

try {
  // ===== [1] PATCH 落地 =====
  console.log('\n[1] KapServerHost.start() -> POST /api/v1/config 落地 secondary_model（首启）');
  const info1 = await withTimeout(host.ensure(home), 90_000, 'ensure#1');
  pid1 = liveInstancePid(home);
  console.log(`  · ready: origin=${info1.origin} gen=${info1.gen} pid=${pid1 ?? '?'} token.len=${info1.token.length}`);

  const applied = globalThis.__csLogs.filter((e) => e.msg === 'secondary model PATCH applied');
  const rejected = globalThis.__csLogs.filter((e) => e.msg === 'secondary model PATCH rejected' || e.msg === 'secondary model PATCH failed');
  ok(applied.length === 1, `宿主日志出现 "secondary model PATCH applied"（key=${applied[0]?.data?.key ?? '?'}）`, JSON.stringify(rejected));
  ok(rejected.length === 0, '无 "secondary model PATCH rejected / failed" 告警', JSON.stringify(rejected));

  const a1 = await readSecondary(info1);
  console.log(`  · GET /api/v1/config -> ${a1.status} code=${a1.code}`);
  console.log(`    secondary_model = ${JSON.stringify(a1.raw)}`);
  ok(a1.status === 200 && a1.code === 0, `GET /api/v1/config 成功（status=${a1.status} code=${a1.code}）`);
  ok(a1.defaultModel === MODEL_A, `server 侧读回 default_model=${a1.defaultModel}（期望 ${MODEL_A}）`);
  ok(!!a1.models && Object.prototype.hasOwnProperty.call(a1.models, MODEL_A), `server 侧读回 models 池含 ${MODEL_A}：${JSON.stringify(a1.models)}`);
  console.log(`  · 落盘 config.toml 片段 = ${JSON.stringify(secondaryToml())}`);

  const meta = await api(info1, '/api/v1/meta');
  const flag = meta.json?.data?.experimental_flags?.['secondary-model'];
  console.log(`  · GET /api/v1/meta -> ${meta.status} experimental_flags['secondary-model']=${flag}（宿主 spawn 时注入 KIMI_CODE_EXPERIMENTAL_SECONDARY_MODEL=1，该开关门控子代理是否吃 secondary_model）`);

  // ===== [2] 设置改动但未换代：server 保持旧值（新设计不再按指纹硬杀） =====
  console.log('\n[2] 设置改为新模型后再次 ensure（未 stop）：引用同一实例，server 仍是旧值');
  cfg = { key: JSON.stringify({ model: MODEL_B, force: false }), payload: payloadPool(MODEL_B) };
  const info1b = await withTimeout(host.ensure(home), 30_000, 'ensure#1b');
  ok(info1b.origin === info1.origin && info1b.gen === info1.gen, `未换代（origin/gen 不变：${info1b.origin} gen=${info1b.gen}）`);
  const a2 = await readSecondary(info1b);
  console.log(`  · secondary_model = ${JSON.stringify(a2.raw)}`);
  ok(a2.defaultModel === MODEL_A, `未换代期间 server 仍是旧值 default_model=${a2.defaultModel}（期望仍是 ${MODEL_A}）`);

  // ===== [3] stop() -> ensure()：换代路径 =====
  console.log('\n[3] stop() -> ensure()（SessionManager 空闲换代的最终动作）：新旧换代 + 新值落地');
  host.stop();
  ok(await waitPidDead(pid1, 15_000), `旧 kimi web 进程已退出（pid ${pid1}）`);
  const info2 = await withTimeout(host.ensure(home), 90_000, 'ensure#2');
  pid2 = liveInstancePid(home);
  console.log(`  · ready: origin=${info2.origin} gen=${info2.gen} pid=${pid2 ?? '?'}`);
  ok(info2.gen > info1.gen, `代次推进（gen ${info1.gen} -> ${info2.gen}；stop 的 reset 与 start 各推进一次）`);
  console.log(`  · origin ${info1.origin} -> ${info2.origin}（kap-server 默认端口空出后被复用属正常，端口相同不代表未换代）`);
  ok(!!pid2 && pid2 !== pid1, `进程确为新生（pid ${pid1} -> ${pid2}）`);
  ok(
    globalThis.__csLogs.filter((e) => e.msg === 'secondary model PATCH applied').length === 2,
    '新实例启动后再次执行 PATCH（applied 日志累计 2 次）',
  );

  const a3 = await readSecondary(info2);
  console.log(`  · GET /api/v1/config -> ${a3.status} code=${a3.code}`);
  console.log(`    secondary_model = ${JSON.stringify(a3.raw)}`);
  ok(a3.defaultModel === MODEL_B, `换代后 server 上是新值 default_model=${a3.defaultModel}（期望 ${MODEL_B}）`);
  console.log(`  · 换代后 config.toml 片段 = ${JSON.stringify(secondaryToml())}`);

  // ===== [4] 附加观察：force 形态 =====
  console.log('\n[4]（附加）切到 force 形态：POST /api/v1/config 为 deep-merge，观察旧 models 键是否被清掉');
  cfg = { key: JSON.stringify({ model: MODEL_B, force: true }), payload: payloadForce(MODEL_B) };
  host.stop();
  ok(await waitPidDead(pid2, 15_000), `上一个 kimi web 进程已退出（pid ${pid2}）`);
  const info3 = await withTimeout(host.ensure(home), 90_000, 'ensure#3');
  const a4 = await readSecondary(info3);
  console.log(`  · secondary_model = ${JSON.stringify(a4.raw)}`);
  ok(a4.force === true && a4.defaultModel === MODEL_B, `force=true + default_model=${MODEL_B} 已落地`);
  const leftover = Object.keys(a4.models ?? {});
  if (leftover.length > 0) {
    console.log(`  \u26a0 观察（非本探针判定项）：POST /api/v1/config 是 merge 语义，旧 models 键残留 [${leftover.join(', ')}]`);
    console.log('    代码级佐证：kimi 侧 session 子代理校验对 force+models 互斥抛 CONFIG_INVALID');
    console.log('    （agent-core-v2 assertValidSubagentModelConfig / SECONDARY_MODEL_FORCE_EXCLUDES_MODELS_MESSAGE，本探针未实测其触发路径）。');
  }
  console.log(`  · force 形态 config.toml 片段 = ${JSON.stringify(secondaryToml())}`);

  host.stop();
  await sleep(500);
} catch (err) {
  console.log(`\n\u2717 探针中断（原始报错原文）：\n${err?.stack ?? err}`);
  failures++;
} finally {
  try {
    host.stop();
  } catch {
    /* already stopped */
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const pid = liveInstancePid(home);
    if (pid) {
      try {
        process.kill(pid);
      } catch {
        /* already dead */
      }
      await waitPidDead(pid, 5_000);
    }
    try {
      rmSync(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
      break;
    } catch (e) {
      if (attempt === 2) console.log(`  (temp home cleanup failed, remove manually: ${home}; ${e?.message ?? e})`);
      else await sleep(1_000);
    }
  }
  rmSync(stubDir, { recursive: true, force: true });
}

console.log('\n[证据] 宿主自身发出的 HTTP 调用（全局 fetch 包裹记录）：');
for (const line of hostHttp) console.log('  · ' + line);

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
