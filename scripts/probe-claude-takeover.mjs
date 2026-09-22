/**
 * probe-claude-takeover.mjs — 实测「引擎内置代理同名接管」在**本机 Claude Code** 上是否成立。
 *
 * 为什么需要：应用侧允许把「深度探索」角色整体顶到引擎原生 `Explore` 槽位
 * （settings.builtinAgentTakeovers，见 src/shared/subagentPresets.ts 的 ENGINE_BUILTIN_AGENTS），
 * 依据是 2026-09-22 真机观察：CLI 的 agent 注册表**按名覆盖**，而内置解析分支只对
 * `source==='built-in'` 生效 —— 同名注册后内置 Explore 的 opus cap 不再参与。
 * 这是**版本相关**的内部行为，CLI 升级后必须能一条命令重验，故本探针入库。
 *
 * 方法（全程零真实 API 消耗）：本地 mock Anthropic 端点 + 隔离 CLAUDE_CONFIG_DIR，
 * 用与适配器**同形态**的控制协议帧驱动真 CLI：
 *   ① baseline：不发 initialize → 内置 Explore（预期落到 opus 槽位 sentinel）；
 *   ② takeover：initialize.agents 注册同名 `Explore`（model=TAKEOVER-SENTINEL）
 *      → 预期子代理请求走 TAKEOVER-SENTINEL（即使主模型是 sonnet 槽）；
 *   ③ takeover+disable：再加 CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS=1（内置整体摘除）
 *      → 预期同样走 TAKEOVER-SENTINEL（最稳组合，供排障见）。
 *
 * 用发：
 *   node scripts/probe-claude-takeover.mjs            # 用 PATH 上的 claude
 *   node scripts/probe-claude-takeover.mjs --cli "C:\\path\\to\\claude.exe" --keep
 * 退出码：0 = 全部符合预期；1 = 有反例（打印表格与证据目录）。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

const argv = process.argv.slice(2);
const argOf = (name, def) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : def;
};
const CLI = argOf('--cli', 'claude');
const KEEP = argv.includes('--keep');
const CASE_TIMEOUT_MS = Number(argOf('--timeout-ms', '90000'));

const PARENT_SENTINEL = 'PARENT-SENTINEL';
const OPUS_SENTINEL = 'OPUS-SENTINEL';
const TAKEOVER_SENTINEL = 'TAKEOVER-SENTINEL';
/** 与适配器同形态的同名接管定义（description/prompt/tools/model 全带上）。 */
const TAKEOVER_AGENTS = {
  Explore: {
    description: 'Probe: read-only codebase search agent (app-managed takeover).',
    prompt: 'You are a read-only exploration subagent. Answer concisely.',
    tools: ['Read', 'Grep', 'Glob'],
    model: TAKEOVER_SENTINEL,
  },
};

/** 每个用例的 mock 端点：父线程第一次请求发 Task 工具调用，子代理请求回文本。 */
function startMock() {
  let taskEmitted = false;
  let toolUseId = '';
  const seen = [];
  const sse = (res, events) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
    for (const [ev, data] of events) res.write('event: ' + ev + '\ndata: ' + JSON.stringify(data) + '\n\n');
    res.end();
  };
  const textEvents = (model, text) => [
    ['message_start', { type: 'message_start', message: { id: 'msg_' + Math.random().toString(36).slice(2), type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } }],
    ['message_stop', { type: 'message_stop' }],
  ];
  const toolEvents = (model, id, input) => [
    ['message_start', { type: 'message_start', message: { id: 'msg_' + Math.random().toString(36).slice(2), type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id, name: 'Task', input: {} } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 5 } }],
    ['message_stop', { type: 'message_stop' }],
  ];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.method !== 'POST' || !/messages/.test(req.url || '')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      let parsed = {};
      try { parsed = JSON.parse(body || '{}'); } catch { /* ignore */ }
      const model = String(parsed.model || '');
      const tools = Array.isArray(parsed.tools) ? parsed.tools.map((t) => t && t.name).filter(Boolean) : [];
      // 父线程请求带 Task/Agent 工具面；子代理请求只有只读工具面（无 Agent/Task）。
      const isParent = tools.includes('Agent') || tools.includes('Task');
      seen.push({ model, isParent, msgCount: Array.isArray(parsed.messages) ? parsed.messages.length : 0 });
      if (!taskEmitted && isParent) {
        taskEmitted = true;
        toolUseId = 'toolu_' + Math.random().toString(36).slice(2);
        return sse(res, toolEvents(model, toolUseId, { description: 'probe explore', prompt: 'read-only probe: report your model', subagent_type: 'Explore' }));
      }
      return sse(res, textEvents(model, isParent ? 'PARENT-DONE' : 'SUBAGENT-DONE'));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen }));
  });
}

function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === 'win32') spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
    else process.kill(-pid, 'SIGKILL');
  } catch { /* ignore */ }
}

/** 跑一个用例：返回 { childModels, resolvedModels, initAgents, ack }。 */
async function runCase({ name, withInit, extraEnv }) {
  const { server, port, seen } = await startMock();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-probe-takeover-'));
  const cfgDir = path.join(root, 'cfg');
  fs.mkdirSync(cfgDir, { recursive: true });
  const childEnv = {
    PATH: process.env.PATH, Path: process.env.Path, SystemRoot: process.env.SystemRoot,
    SystemDrive: process.env.SystemDrive, windir: process.env.windir, ComSpec: process.env.ComSpec,
    PATHEXT: process.env.PATHEXT, TEMP: process.env.TEMP, TMP: process.env.TMP,
    USERPROFILE: process.env.USERPROFILE, HOMEDRIVE: process.env.HOMEDRIVE, HOMEPATH: process.env.HOMEPATH,
    APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA,
    NUMBER_OF_PROCESSORS: process.env.NUMBER_OF_PROCESSORS, OS: process.env.OS,
    PROCESSOR_ARCHITECTURE: process.env.PROCESSOR_ARCHITECTURE,
    CLAUDE_CONFIG_DIR: cfgDir,
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + port,
    ANTHROPIC_AUTH_TOKEN: 'probe',
    ANTHROPIC_DEFAULT_SONNET_MODEL: PARENT_SENTINEL,
    ANTHROPIC_DEFAULT_OPUS_MODEL: OPUS_SENTINEL,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: 'HAIKU-SENTINEL',
    DISABLE_TELEMETRY: '1', DISABLE_ERROR_REPORTING: '1', DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    ...(extraEnv ?? {}),
  };
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--include-partial-messages', '--verbose', '--permission-mode', 'bypassPermissions', '--model', 'sonnet'];
  // 不带路径的裸命令名（claude.ps1/.cmd）需要 shell 解析；带路径时直接 spawn，避免 shell 吞空格。
  const useShell = process.platform === 'win32' && !/[\\/]/.test(CLI);
  const child = spawn(CLI, args, { env: childEnv, cwd: root, shell: useShell, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const result = { name, childModels: [], resolvedModels: [], initAgents: null, ack: null, stderr: '' };
  let buf = '';
  let sentUser = false;
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    killTree(child.pid);
    server.close();
    // Windows 上被杀进程可能仍持句柄：稍后再删一次（仍失败只留临时目录，不影响判定）。
    setTimeout(() => {
      if (KEEP) return;
      try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
    }, 1200);
  };
  const send = (o) => { try { child.stdin.write(JSON.stringify(o) + '\n'); } catch { /* ignore */ } };
  const sendUser = () => { if (!sentUser) { sentUser = true; send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'spawn the Explore agent now' }] } }); } };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let ev;
      try { ev = JSON.parse(line); } catch { continue; }
      if (ev.type === 'control_response' && ev.response?.request_id === 'agents-init-probe') {
        result.ack = String(ev.response?.subtype ?? '');
        sendUser();
      }
      if (ev.type === 'system' && ev.subtype === 'init') result.initAgents = Array.isArray(ev.agents) ? ev.agents.slice() : [];
      if (ev.type === 'user' && ev.tool_use_result?.resolvedModel) result.resolvedModels.push(String(ev.tool_use_result.resolvedModel));
      if (ev.type === 'control_request' && ev.request?.subtype === 'can_use_tool') {
        send({ type: 'control_response', response: { subtype: 'success', request_id: ev.request_id, response: { behavior: 'allow', updatedInput: ev.request.input } } });
      }
      if (ev.type === 'result') setTimeout(() => { finish(); }, 500);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => { result.stderr = (result.stderr + String(d)).slice(-2000); });
  child.on('exit', () => finish());

  await new Promise((r) => setTimeout(r, 1200));
  if (withInit) send({ type: 'control_request', request_id: 'agents-init-probe', request: { subtype: 'initialize', agents: TAKEOVER_AGENTS } });
  else sendUser();

  const deadline = Date.now() + CASE_TIMEOUT_MS;
  while (!done && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  finish();
  // 子代理请求 = 非父线程请求（父请求带 Agent/Task 工具面）。
  result.childModels = seen.filter((s) => !s.isParent).map((s) => s.model);
  return { result, root, seen };
}

const only = argOf('--case', '');
const cases = [
  { name: 'baseline', withInit: false, expect: OPUS_SENTINEL, note: '内置 Explore 的硬编码 opus 槽位（cap 存在性对照）' },
  { name: 'takeover', withInit: true, expect: TAKEOVER_SENTINEL, note: '同名注册 Explore(model=TAKEOVER-SENTINEL) → 应绕过 cap' },
  { name: 'takeover+disable', withInit: true, env: { CLAUDE_CODE_DISABLE_EXPLORE_PLAN_AGENTS: '1' }, expect: TAKEOVER_SENTINEL, note: '叠加内置摘除开关（最稳组合）' },
].filter((c) => !only || c.name === only);

const rows = [];
let failures = 0;
for (const c of cases) {
  const { result, root } = await runCase({ name: c.name, withInit: c.withInit, extraEnv: c.env });
  const childModel = result.childModels[0] ?? '(none)';
  const ok = childModel === c.expect;
  if (!ok) failures += 1;
  rows.push({
    case: c.name,
    'child request model': childModel,
    'resolvedModel': result.resolvedModels[0] ?? '(none)',
    initAgents: (result.initAgents ?? []).join(',') || '(none)',
    ack: result.ack ?? '(none)',
    expect: c.expect,
    verdict: ok ? 'PASS' : 'FAIL',
    evidence: KEEP ? root : '',
    note: c.note,
  });
}
console.log('\n=== probe-claude-takeover ===');
console.table(rows.map(({ note, evidence, ...rest }) => rest));
for (const r of rows) console.log(`- ${r.case}: ${r.note}${r.evidence ? '  [evidence] ' + r.evidence : ''}`);
console.log(failures === 0 ? '\nALL PASS ✅' : `\n${failures} FAIL ❌（反例见上表；加 --keep 保留证据目录）`);
process.exit(failures === 0 ? 0 : 1);
