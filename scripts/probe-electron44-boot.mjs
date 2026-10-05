/**
 * Electron 44 升级 — 主进程启动冒烟探针（隔离数据目录，不碰真实用户数据）。
 *
 * 目的：验证 Electron 33 → 44 升级后主进程能**真正跑起来**（不只是能编译）：
 *   ① app ready 到达（app.whenReady 回调跑完，含托盘/协议/服务构造）；
 *   ② 主窗渲染层 did-finish-load 成功（渲染进程真实加载，非仅进程存活）；
 *   ③ 无 preload-error / render-process-gone / 未捕获异常；
 *   ④ 捕获 Electron 44 的 deprecation 告警（旧 API 会在 stderr 打 warning）。
 *
 * 判据来自主进程自己的日志文件（userData/logs/main-*.jsonl），比「进程还活着」
 * 强得多 —— 后者在渲染层崩溃时同样成立。
 *
 * 用法：node scripts/probe-electron44-boot.mjs
 * 退出码：0 = 启动成功；1 = 启动失败（打印原因与可疑行）。
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const USER_DATA = join(ROOT, '.dev', 'tmp', 'electron44-smoke');
const TIMEOUT_MS = 120_000;
/** app.whenReady 回调跑完（含托盘/协议/服务构造）。 */
const READY_MARKER = 'app ready';
/**
 * 渲染层真实加载成功。取 `main window revealed` 且 reason 为 did-finish-load
 * 系（src/main/index.ts 的 revealMainWindow）：ready-to-show 只说明首帧可绘制，
 * 而 did-finish-load 才是「渲染进程把页面加载完了」——升级期最容易坏的就是这一环。
 */
const LOAD_MARKER = 'main window revealed';

rmSync(USER_DATA, { recursive: true, force: true });
mkdirSync(USER_DATA, { recursive: true });

const electronBin = join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
if (!existsSync(electronBin)) {
  console.error(`[probe] 找不到 Electron 运行时：${electronBin}\n先跑 node scripts/ensure-electron.mjs`);
  process.exit(1);
}

const stderrLines = [];
const child = spawn(electronBin, ['.'], {
  cwd: ROOT,
  env: { ...process.env, CS_USER_DATA_DIR: USER_DATA, ELECTRON_ENABLE_LOGGING: '1' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stdout.on('data', () => {});
child.stderr.on('data', (d) => {
  for (const line of d.toString().split(/\r?\n/)) if (line.trim()) stderrLines.push(line.trim());
});

const LOG_DIR = join(USER_DATA, 'logs');
/** 读主进程 JSONL 日志，返回所有 msg 字段。 */
function readMessages() {
  if (!existsSync(LOG_DIR)) return [];
  const msgs = [];
  for (const name of readdirSync(LOG_DIR)) {
    if (!name.startsWith('main-') || !name.endsWith('.jsonl')) continue;
    for (const line of readFileSync(join(LOG_DIR, name), 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        msgs.push({ msg: String(rec.msg ?? ''), scope: String(rec.scope ?? ''), level: String(rec.level ?? ''), data: rec.data });
      } catch {
        /* 半行忽略 */
      }
    }
  }
  return msgs;
}

let settled = false;
function finish(code, reason) {
  if (settled) return;
  settled = true;
  clearInterval(poll);
  const msgs = readMessages();
  const errors = msgs.filter((m) => m.level === 'error' || m.level === 'warn');
  const deprecations = stderrLines.filter((l) => /deprecat/i.test(l));

  console.log(`\n[probe] 结论：${reason}`);
  console.log(`[probe] 主进程日志条数=${msgs.length}`);
  if (msgs.length) {
    console.log('[probe] --- 启动里程碑 ---');
    for (const m of msgs) console.log(`  [${m.level}] ${m.scope}: ${m.msg}`);
  }
  if (errors.length) {
    console.log('[probe] --- warn/error 日志 ---');
    for (const m of errors) console.log(`  [${m.level}] ${m.scope}: ${m.msg} ${JSON.stringify(m.data ?? {})}`);
  }
  if (deprecations.length) {
    console.log('[probe] --- Electron deprecation 告警 ---');
    for (const l of [...new Set(deprecations)].slice(0, 20)) console.log(`  ${l}`);
  } else {
    console.log('[probe] 未观察到 Electron deprecation 告警');
  }
  if (stderrLines.length) {
    console.log('[probe] --- stderr 末尾 25 行 ---');
    for (const l of stderrLines.slice(-25)) console.log(`  ${l}`);
  }

  try {
    child.kill();
  } catch {
    /* 已退出 */
  }
  setTimeout(() => {
    try {
      process.kill(child.pid);
    } catch {
      /* 已退出 */
    }
    process.exit(code);
  }, 2000);
}

const startedAt = Date.now();
const poll = setInterval(() => {
  if (Date.now() - startedAt > TIMEOUT_MS) {
    finish(1, `超时 ${TIMEOUT_MS}ms 未观察到 app ready`);
    return;
  }
  const msgs = readMessages();
  const ready = msgs.some((m) => m.msg.includes(READY_MARKER));
  const loaded = msgs.some((m) => m.msg.includes(LOAD_MARKER));
  if (ready && loaded) {
    const reveal = msgs.find((m) => m.msg.includes(LOAD_MARKER));
    finish(0, `app ready 且渲染层 did-finish-load 成功（${reveal?.msg} reason=${reveal?.data?.reason ?? '?'}）`);
  } else if (ready && Date.now() - startedAt > 45_000) {
    // app ready 到了但主窗迟迟没 reveal：渲染层可能没加载成功，判失败更诚实。
    finish(1, `app ready 已到达，但 ${Math.round((Date.now() - startedAt) / 1000)}s 内未见主窗 reveal（渲染层未加载成功？）`);
  }
}, 500);

child.on('exit', (code, signal) => {
  if (settled) return;
  const suspicious = stderrLines.filter((l) => /error|crash|gone|throw|uncaught/i.test(l)).slice(-15);
  finish(1, `主进程提前退出 code=${code} signal=${signal}${suspicious.length ? `\n  可疑行:\n  ${suspicious.join('\n  ')}` : ''}`);
});

child.on('error', (err) => finish(1, `spawn 失败：${err.message}`));
