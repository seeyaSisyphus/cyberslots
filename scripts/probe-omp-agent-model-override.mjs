/**
 * probe-omp-agent-model-override.mjs — 真机探针：`task.agentModelOverrides`
 * 是否真的落到 spawn 出来的子代理上（实测，非代码推断）。
 *
 * 原理：omp 支持非交互单发 `-p --mode json`（src/modes/print-mode.ts：json
 * 模式输出全部事件）。事件流里 task 工具结果自带 `details.results[]/
 * progress[].resolvedModel`（src/task/executor.ts:2449），即子代理实际使用的
 * `<provider>/<id>[[:level]]`。本探针让主模型派发一个子代理，从 stdout JSON
 * 事件流里抽取该字段，抽到即杀进程（省掉主模型收尾请求）。
 *
 * 与 CyberSlots 生产路径一致：`--config <overlay.json>`（SessionManager.
 * ompSubagentConfigFile 生成的 {'task':{'agentModelOverrides':{<slug>:<model>}}}）。
 * 叠加顺序 global → project → overlay（settings.ts:「global → project →
 * overrides; project wins over global」），overlay 优先级最高。
 *
 * 用法（可选参数；临时产物只写 %TEMP%）：
 *   node scripts/probe-omp-agent-model-override.mjs \
 *     --main-model <主模型> [--agent scout] [--override <子代理模型>] \
 *     [--prompt-file <txt> | --prompt "..."] [--timeout 240000] [--dump] [--keep]
 *
 *   --override 省略    = 基线组：不带 --config overlay
 *   --override <model> = 实验组：生成 overlay 并传 --config
 *   --prompt-file 推荐（Windows shell 会把提示词里的双引号 mangled 截断，
 *                  实测 `--prompt "...\\"scout\\"..."` 传到 omp 时只剩半句）
 *   --dump 额外打印 stdout 头部；--keep 保留沙箱目录；--no-kill 不早停
 *          （默认抽到 resolvedModel 即杀，子代理 requests 停在 0 —— 拿到的是
 *           spawn 绑定证据；--no-kill 会多烧一轮最小子代理请求）
 *
 * 观测点（双通道交叉验证）：
 *   ① stdout JSON 事件流 tool_execution_update.partialResult.details.progress[i]
 *      → resolvedModel / resolvedModelIdentity / resolvedThinkingLevel /
 *        resolvedModelIsFallback（抽到即 kill，省掉主模型收尾请求）
 *   ② %TEMP%/omp-task-<hex>/<AgentId>.jsonl 的 session_init.resolvedModel
 *      （executor.ts appendSessionInit），防协议漂移
 *
 * 退出码：0 = 抓到子代理 resolvedModel；2 = 未抓到（超时/未派发/报错）。
 */
 *
 * ⚠ 历史探针（ACP 考古）：omp 的 ACP 适配器已从本程序移除，本脚本仅保留
 *   上游协议事实的复现步骤作见；其 import/路径已指向共享件 ompShared，
 *   运行前请自行核对当前代码结构。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---------------------------------------------------------------- CLI 解析
const argv = process.argv.slice(2);
function flag(name, fallback) {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return fallback;
  const next = argv[i + 1];
  return next && !next.startsWith('--') ? next : true;
}
const mainModel = typeof flag('main-model') === 'string' ? flag('main-model') : undefined;
const agentName = typeof flag('agent') === 'string' ? flag('agent') : 'scout';
const overrideRaw = flag('override');
const override = typeof overrideRaw === 'string' ? overrideRaw : undefined;
const timeoutMs = Number(typeof flag('timeout') === 'string' ? flag('timeout') : 240_000);
const dumpAll = argv.includes('--dump');
const noKill = argv.includes('--no-kill'); // 不早停：让子代理至少跑完一轮请求（成本略高）
const keep = argv.includes('--keep');
if (!mainModel) {
  console.error(
    'usage: node scripts/probe-omp-agent-model-override.mjs --main-model <model> [--override <model>] [--agent scout] [--prompt-file <txt>] [--timeout 240000]',
  );
  process.exit(64);
}

// ---------------------------------------------------------------- 定位 omp
const npmDir = join(process.env.APPDATA ?? '', 'npm');
const bunExe = join(npmDir, 'node_modules', 'bun', 'bin', 'bun.exe');
const bunCmd = join(npmDir, 'bun.cmd');
const cliJs = join(npmDir, 'node_modules', '@oh-my-pi', 'pi-coding-agent', 'dist', 'cli.js');
// 优先直调 bun.exe（shell:false，argv 不经 cmd.exe 引号规则，提示词可含任意字符）
const runner = existsSync(bunExe) ? { cmd: bunExe, shell: false } : { cmd: bunCmd, shell: true };

// ---------------------------------------------------------------- 临时沙箱
const root = mkdtempSync(join(tmpdir(), 'omp-ovr-probe-'));
const sandbox = join(root, 'sandbox');
mkdirSync(sandbox, { recursive: true });
writeFileSync(join(sandbox, 'a.txt'), 'a\n');
writeFileSync(join(sandbox, 'b.txt'), 'b\n');
writeFileSync(join(sandbox, 'c.txt'), 'c\n');
const overlayPath = join(root, 'subagents.json');
let overlayContent = null;
if (override) {
  // 与 SessionManager.ompSubagentConfigFile 生成物逐字节同形（JSON = YAML 子集）
  overlayContent = JSON.stringify({ task: { agentModelOverrides: { [agentName]: override } } }, null, 2);
  writeFileSync(overlayPath, overlayContent, 'utf8');
}

// 提示词来源：--prompt-file > --prompt > 默认。优先用文件，避免 Windows shell 引号 mangled。
const promptFile = typeof flag('prompt-file') === 'string' ? flag('prompt-file') : undefined;
const prompt = promptFile
  ? readFileSync(promptFile, 'utf8').trim()
  : typeof flag('prompt') === 'string'
    ? flag('prompt')
    : `Call the task tool exactly once with agent='${agentName}' and task='Reply with the single word: ok'. Then reply with only: ok`;

const args = [
  cliJs,
  ...(override ? ['--config', overlayPath] : []),
  '-p',
  '--mode',
  'json',
  '--model',
  mainModel,
  '--auto-approve',
  '--no-extensions',
  '--no-session',
  '--cwd',
  sandbox,
  prompt,
];
const quoteForCmd = (a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a);
const cmdline = [runner.cmd, ...args].map(quoteForCmd).join(' ');
console.error(`[probe] cmd: ${cmdline}`);

// ---------------------------------------------------------------- spawn
const child = spawn(runner.cmd, args, {
  cwd: sandbox,
  shell: runner.shell,
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});

let stdout = '';
let stderr = '';
let hitFound = false;
const resolvedHits = [];

function pick(rec) {
  const keys = [
    'agent', 'index', 'status', 'id', 'modelOverride', 'modelRole', 'resolvedModel',
    'resolvedModelIdentity', 'resolvedThinkingLevel', 'resolvedModelIsFallback', 'exitCode',
  ];
  const out = {};
  for (const k of keys) if (rec[k] !== undefined) out[k] = rec[k];
  return out;
}

/** 递归扫描任意 JSON 事件，收集带 resolvedModel 的条目。 */
function scan(node, path = '$') {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach((v, i) => scan(v, `${path}[${i}]`));
    return;
  }
  if (typeof node.resolvedModel === 'string' || typeof node.resolvedModelIdentity === 'string') {
    resolvedHits.push({ path, ...pick(node) });
  }
  for (const [k, v] of Object.entries(node)) scan(v, `${path}.${k}`);
}

function onLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return;
  let evt;
  try {
    evt = JSON.parse(trimmed);
  } catch {
    return; // 非 JSON 行
  }
  scan(evt);
  if (resolvedHits.length > 0 && !hitFound && !noKill) {
    hitFound = true;
    child.kill(); // 已拿到子代理实测模型，省掉主模型收尾请求
  }
}

let tail = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (d) => {
  stdout += d;
  const parts = (tail + d).split(/\r?\n/);
  tail = parts.pop() ?? '';
  for (const l of parts) onLine(l);
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', (d) => {
  stderr += d;
  process.stderr.write(d); // 实时透出 omp 进度 / 认证错误
});

const timer = setTimeout(() => child.kill(), timeoutMs);
timer.unref?.();

child.on('exit', (code) => {
  clearTimeout(timer);
  if (tail) onLine(tail);
  const dumpPath = join(tmpdir(), `omp-ovr-probe-events-${Date.now()}.jsonl`);
  try {
    writeFileSync(dumpPath, stdout, 'utf8');
  } catch {}
  // 兜底观测点：print/--no-session 时子代理产物落 %TEMP%/omp-task-*，其 session
  // init 行也带 resolvedModel（executor.ts appendSessionInit）。列出来做交叉验证。
  const artifactHits = [];
  try {
    const cutoff = Date.now() - 15 * 60_000;
    for (const entry of readdirSync(tmpdir())) {
      if (!/^omp-(task|eval-agent)-/.test(entry)) continue;
      const dir = join(tmpdir(), entry);
      let st;
      try {
        st = statSync(dir);
      } catch {
        continue;
      }
      if (!st.isDirectory() || st.mtimeMs < cutoff) continue;
      for (const file of readdirSync(dir)) {
        const full = join(dir, file);
        let text;
        try {
          text = readFileSync(full, 'utf8');
        } catch {
          continue;
        }
        for (const m of text.matchAll(/"resolvedModel"\s*:\s*"([^"]+)"/g)) {
          artifactHits.push({ dir: entry, file, resolvedModel: m[1] });
        }
      }
    }
  } catch {}
  const report = {
    agent: agentName,
    mainModel,
    override: override ?? null,
    overlay: override ? { path: overlayPath, content: overlayContent } : null,
    cmdline,
    prompt,
    mainRequestsObserved: (stdout.match(/"type":"message_start"/g) ?? []).length,
    resolvedModelHits: resolvedHits,
    artifactHits,
    exitCode: code,
    killedAfterHit: hitFound,
    dumpPath,
    stderrTail: stderr.slice(-3000),
  };
  if (dumpAll && stdout.length > 4000) report.stdoutHead = stdout.slice(0, 4000);
  console.log(JSON.stringify(report, null, 2));
  if (!keep) rmSync(root, { recursive: true, force: true });
  else console.error(`[probe] sandbox kept at ${root}`);
  process.exit(resolvedHits.length ? 0 : 2);
});
