/**
 * Probe — omp（oh-my-pi）ACP `thinking` 档位下发通路实测（零 token）：
 *   1. session/new 的 configOptions 是否含 id='thinking' 及其值域/当前值；
 *   2. setSessionConfigOption({configId:'thinking'}) 是否生效（响应 configOptions
 *      currentValue 更新 + 引擎会话 transcript 落 `thinking_level_change`）；
 *   3. 反面对照：{optionId:'thinking'} 必被拒（2026-09-16 前的 CyberSlots 实现
 *      用的就是该字段名 → 思考档从未真正生效，本条即回归锚点）。
 *
 * 不发送 prompt（不消耗模型 token）。用法：
 *   node scripts/probe-omp-thinking.mjs            # 自动选档（当前档之外的最大档）
 *   node scripts/probe-omp-thinking.mjs --value max
 */
 *
 * ⚠ 历史探针（ACP 考古）：omp 的 ACP 适配器已从本程序移除，本脚本仅保留
 *   上游协议事实的复现步骤作见；其 import/路径已指向共享件 ompShared，
 *   运行前请自行核对当前代码结构。

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable, Writable } from 'node:stream';

import { ClientSideConnection, ndJsonStream } from '@agentclientprotocol/sdk';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORK_DIR = join(ROOT, '.dev', 'omp-thinking-probe');
mkdirSync(WORK_DIR, { recursive: true });

const argVal = (flag) => {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

/** 与 src/main/engine/ompShared/resolveOmp.ts 同序解析（OMP_BIN 可覆盖）。 */
function resolveOmp() {
  if (process.env.OMP_BIN) return { command: process.env.OMP_BIN, args: [] };
  const installer = process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'omp', 'omp.exe') : '';
  if (installer && existsSync(installer)) return { command: installer, args: [] };
  const npmDir = process.env.APPDATA ? join(process.env.APPDATA, 'npm') : '';
  const bunCmd = npmDir ? join(npmDir, 'bun.cmd') : '';
  const cliJs = npmDir ? join(npmDir, 'node_modules', '@oh-my-pi', 'pi-coding-agent', 'dist', 'cli.js') : '';
  if (bunCmd && cliJs && existsSync(bunCmd) && existsSync(cliJs)) {
    return { command: bunCmd, args: [cliJs], shell: true };
  }
  return { command: 'omp', args: [], shell: true };
}

const withTimeout = (promise, ms, tag) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${tag} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

const spec = resolveOmp();
const child = spawn(spec.command, [...spec.args, 'acp', '--no-extensions'], {
  cwd: WORK_DIR,
  shell: spec.shell ?? false,
  stdio: ['pipe', 'pipe', 'pipe'],
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', (d) => process.stderr.write(`[stderr] ${d}`));

let pushedUpdate = null;
const client = new ClientSideConnection(
  () => ({
    async sessionUpdate(n) {
      const u = n.update ?? {};
      if (u.sessionUpdate === 'config_option_update') {
        pushedUpdate = (u.configOptions ?? []).find((o) => o.id === 'thinking') ?? null;
        console.log('[update] config_option_update thinking =>', JSON.stringify(pushedUpdate));
      }
    },
    async requestPermission() {
      return { outcome: { outcome: 'cancelled' } };
    },
    async readTextFile() {
      throw new Error('disabled');
    },
    async writeTextFile() {
      throw new Error('disabled');
    },
  }),
  ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)),
);

const thinkingOf = (opts) => (opts ?? []).find((o) => o.id === 'thinking');

/** 会话 transcript 定位：~/.omp/agent/sessions/<encoded-cwd>/<ts>_<sessionId>.jsonl */
function findTranscript(sessionId) {
  const root = join(homedir(), '.omp', 'agent', 'sessions');
  if (!existsSync(root)) return null;
  const hits = [];
  for (const dir of readdirSync(root)) {
    const d = join(root, dir);
    if (!statSync(d).isDirectory()) continue;
    for (const f of readdirSync(d)) {
      if (f.includes(sessionId) && f.endsWith('.jsonl')) hits.push(join(d, f));
    }
  }
  return hits.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] ?? null;
}

let ok = true;
try {
  await withTimeout(
    client.initialize({
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    }),
    30_000,
    'initialize',
  );
  const sess = await withTimeout(client.newSession({ cwd: WORK_DIR, mcpServers: [] }), 30_000, 'session/new');
  const th = thinkingOf(sess.configOptions);
  console.log('[probe] sessionId =', sess.sessionId);
  console.log('[probe] session/new thinking =>', JSON.stringify(th));
  if (!th) {
    console.error('[probe] FAIL: session/new 未广告 thinking config option');
    process.exit(1);
  }

  const options = (th.options ?? []).map((o) => o.value).filter(Boolean);
  const wanted = argVal('--value') ?? [...options].reverse().find((v) => v !== th.currentValue) ?? options[options.length - 1];
  console.log(`[probe] 当前档 = ${th.currentValue}；值域 = ${options.join('/')}；目标档 = ${wanted}`);

  // ① 正路径：configId
  let positiveOk = false;
  try {
    const res = await withTimeout(
      client.setSessionConfigOption({ sessionId: sess.sessionId, configId: 'thinking', value: wanted }),
      15_000,
      'set(configId)',
    );
    const after = thinkingOf(res?.configOptions);
    positiveOk = after?.currentValue === wanted;
    console.log(`[probe] set(configId) thinking=${wanted} → ${positiveOk ? '✅ 生效' : `❌ currentValue=${after?.currentValue}`}`);
  } catch (e) {
    console.log(`[probe] set(configId) thinking=${wanted} ❌ 被拒: ${e?.message ?? e}`);
  }
  ok &&= positiveOk;

  // ② 正路径：config_option_update 推送（订阅已安装时由 lifetime 事件触发）
  console.log(`[probe] config_option_update 推送 => ${pushedUpdate ? `✅ current=${pushedUpdate.currentValue}` : '（未推送，允许：取决于订阅时序）'}`);

  // ③ 反面对照：optionId（历史缺陷字段名）必须被拒
  let negativeRejected = false;
  try {
    await withTimeout(
      client.setSessionConfigOption({ sessionId: sess.sessionId, optionId: 'thinking', value: wanted }),
      15_000,
      'set(optionId)',
    );
    console.log('[probe] set(optionId) => ❌ 竟然被接受（与源码不符，需复核）');
  } catch (e) {
    negativeRejected = true;
    console.log(`[probe] set(optionId) => ✅ 如预期被拒: ${e?.message ?? e}`);
  }
  ok &&= negativeRejected;

  // ④ 兜底实证：引擎会话 transcript 是否落了 configured 档位（真正的"生效"证据）
  await new Promise((r) => setTimeout(r, 400));
  const transcript = findTranscript(sess.sessionId);
  if (!transcript) {
    console.log('[probe] transcript => （未定位到 jsonl，跳过落盘核对）');
  } else {
    const lines = readFileSync(transcript, 'utf8').split('\n').filter(Boolean);
    const changes = lines
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter((e) => e && e.type === 'thinking_level_change');
    const last = changes[changes.length - 1];
    const recorded = last?.configured === wanted || last?.thinkingLevel === wanted;
    console.log(`[probe] transcript => ${transcript}`);
    console.log(`[probe] 落盘档位 ${recorded ? '✅' : '❌'} last thinking_level_change = ${JSON.stringify(last)}`);
    ok &&= recorded;
  }
} catch (e) {
  console.error('[probe] FAIL:', e?.message ?? e);
  ok = false;
} finally {
  child.kill();
  console.log(ok ? '\n[probe] PASS — configId 是 omp 思考档的正确 wire 字段名' : '\n[probe] FAIL');
  process.exit(ok ? 0 : 1);
}
