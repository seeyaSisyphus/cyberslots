/**
 * probe-codex-agent-role.mjs — 真机探针：codex `agents.<slug>.config_file` 角色覆写文件
 * 在「不含 developer_instructions」时，codex 到底是
 *   (a) 忽略该文件（覆盖静默失效 + stderr/事件流出现 "Ignoring malformed agent role definition"），
 *   (b) 接受该文件、只覆盖文件里写了的字段（model/description），不动子代理指令，
 *   (c) 接受该文件但把 instructions 清空（行为断层）。
 *
 * 观测通道（不靠代码推断）：
 *   ① 启动期校验：把 responses 端点指到本脚本自起的 stub HTTP 服务（立即 400，零模型成本），
 *      跑 `codex exec --json`，看角色文件校验告警是否出现（C 变体=非法 TOML 会打路径）。
 *   ② 请求体抓取：同一个 stub 记录发出去的 /v1/responses 请求体，从中提取
 *      spawn_agent 工具 agent_type 参数的 `Available roles:` 区块 —— 证明 config_file 的
 *      description/model 是否真的被消费（基线 vs A 变体对照）。
 *   ③（--spawn，会产生真实模型调用）真实 spawn 一次 explorer 子代理，然后从子会话 rollout
 *      (`<CODEX_HOME>/sessions/<YYYY>/<MM>/<DD>/rollout-*.jsonl`) 读子代理的 developer 消息与 turn_context.model，
 *      判定指令有没有被清空，以及主/子模型是否真的分流。
 *
 * 用法（临时产物只写 %TEMP%）：
 *   node scripts/probe-codex-agent-role.mjs                 # 阶段①+②（零模型成本）
 *   node scripts/probe-codex-agent-role.mjs --spawn         # 追加阶段③（3 次最小真实调用）
 *   node scripts/probe-codex-agent-role.mjs --spawn-rollouts <基线rollout>,<A rollout>,<B rollout>
 *                                       # 复用已抓到的子会话 rollout 做阶段③判定（不再烧模型调用）
 *   node scripts/probe-codex-agent-role.mjs --keep          # 保留临时目录（默认跑完清理）
 *   CODEX_PROBE_BIN=<codex.exe 绝对路径>                     # 覆盖被测二进制（默认见 resolveCodexBin）
 *   CODEX_PROBE_MODEL=<覆盖用模型>                           # 覆盖变体里写的 model（默认 minimax-m3）
 *
 * stdout 只输出最终 JSON 结论；过程日志走 stderr。退出码 0=探针跑完，2=文件系统/二进制缺失等硬失败。
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const hasFlag = (f) => argv.includes(f);
const optValue = (f, d) => { const i = argv.indexOf(f); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const WITH_SPAWN = hasFlag('--spawn');
const ROLLOUT_REUSE = optValue('--spawn-rollouts', '').split(',').map((s) => s.trim()).filter(Boolean);
const KEEP = hasFlag('--keep');
const TIMEOUT_MS = Number(optValue('--timeout', '240000'));
const OVERRIDE_MODEL = process.env.CODEX_PROBE_MODEL || 'minimax-m3';
const log = (...a) => console.error('[probe-codex-agent-role]', ...a);

const DEFAULT_BIN = join(process.env.APPDATA || '', 'npm', 'node_modules', '@openai', 'codex', 'node_modules',
  '@openai', 'codex-win32-x64', 'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe');
function resolveCodexBin() {
  const cand = [process.env.CODEX_PROBE_BIN, DEFAULT_BIN, '/usr/local/bin/codex'].filter(Boolean);
  for (const c of cand) if (existsSync(c)) return c;
  return 'codex';
}
const CODEX_BIN = resolveCodexBin();
const CODEX_HOME = process.env.CODEX_HOME || join(homedir(), '.codex');

// ---------------------------------------------------------------- 变体文件
const MARK = { A: 'PROBE-DESC-A7f3a', B: 'PROBE-DESC-B7f3a', C: 'PROBE-DESC-C7f3a', D: 'PROBE-DESC-D7f3a' };
const INSTR_B = 'PROBE-INSTR-9c2d You are a probe explorer. Always answer with the exact token PROBE-OK.';
function variants() {
  return {
    // A：现网 CyberSlots 生成形态（内置角色只选模型 → name/description/model，无 developer_instructions）
    'A-no-instructions': { key: 'agents.explorer.config_file', body: `name = 'explorer'\ndescription = '${MARK.A}'\nmodel = '${OVERRIDE_MODEL}'\n` },
    // B：对照（补上 developer_instructions）
    'B-with-instructions': { key: 'agents.explorer.config_file', body: `name = 'explorer'\ndescription = '${MARK.B}'\nmodel = '${OVERRIDE_MODEL}'\ndeveloper_instructions = '${INSTR_B}'\n` },
    // C：非法 TOML（对照组：验证校验发生在启动期并打印文件路径）
    'C-broken-toml': { key: 'agents.explorer.config_file', body: `name = 'explorer'\ndescription = '${MARK.C}'\nmodel = \n` },
    // D：自定义角色名 + 无 developer_instructions（证明「要求 developer_instructions」不是内置角色专属规则）
    'D-custom-no-instr': { key: 'agents.cs-probe-role.config_file', body: `name = 'cs-probe-role'\ndescription = '${MARK.D}'\nmodel = '${OVERRIDE_MODEL}'\n` },
    // E：只有 name（缺 description）→ 应是唯一会触发 "must define a description" 的形态
    'E-only-name': { key: 'agents.cs-probe-min.config_file', body: `name = 'cs-probe-min'\n` },
  };
}

// ---------------------------------------------------------------- 子进程工具
function run(cmd, args, timeoutMs) {
  return new Promise((resolve) => {
    const out = [], err = [];
    const t0 = Date.now();
    const child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    const killer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, timeoutMs);
    child.on('error', (e) => { clearTimeout(killer); resolve({ code: -1, out: out.join(''), err: err.join('') + String(e), ms: Date.now() - t0 }); });
    child.on('exit', (code) => { clearTimeout(killer); resolve({ code: code ?? -1, out: out.join(''), err: err.join(''), ms: Date.now() - t0 }); });
  });
}
const jsonLines = (s) => s.split(/\r?\n/).filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
const errMsgs = (obj) => jsonLines(obj.out).map((o) => o.item?.message || o.payload?.item?.message || o.message || o.payload?.message).filter((m) => typeof m === 'string');

function startStub(mode) {
  const stubRef = { capturePath: null };
  let port = 0;
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      if (mode === 'capture' && stubRef.capturePath) writeFileSync(stubRef.capturePath, body, 'utf8');
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'probe-stub', type: 'probe' } }));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(Object.assign(stubRef, { port, close: () => server.close() })); }));
}

/** 用 stub 端点跑一次 `codex exec --json`（零模型成本）；用于启动期校验与请求体抓取。 */
async function runWithStub(stub, roleArgs, capturePath, cwd) {
  if (capturePath) stub.capturePath = capturePath;
  const args = [
    'exec', '--json', '--skip-git-repo-check', '-s', 'read-only', '-C', cwd,
    '-c', `model_providers.custom.base_url="http://127.0.0.1:${stub.port}/v1"`,
    '-c', 'model_providers.custom.request_max_retries=0',
    '-c', 'model_providers.custom.stream_max_retries=0',
    ...roleArgs, 'ping',
  ];
  const r = await run(CODEX_BIN, args, 120000);
  return { cmd: [CODEX_BIN, ...args].map((a) => (a.includes(' ') ? JSON.stringify(a) : a)).join(' '), res: r, msgs: errMsgs(r), capturePath };
}

// ---------------------------------------------------------------- 阶段① 启动期校验矩阵
async function phaseStartup(dir, cwd) {
  const stub = await startStub('fail');
  const vs = variants();
  const results = {};
  for (const [name, v] of Object.entries(vs)) {
    const file = join(dir, name + '.toml');
    writeFileSync(file, v.body, 'utf8');
    const r = await runWithStub(stub, ['-c', `${v.key}='${file}'`], null, cwd);
    const malformed = r.msgs.filter((m) => /agent role/i.test(m));
    results[name] = {
      file,
      cmd: r.cmd,
      exitCode: r.res.code,
      elapsedMs: r.res.ms,
      fileBody: v.body.trim(),
      malformedWarnings: malformed.length,
      firstWarning: malformed[0] ? malformed[0].split('\n')[0] : null,
      acceptedSilently: malformed.length === 0,
      stdoutHead: r.res.out.slice(0, 400),
      stderrTail: r.res.err.slice(-300),
    };
    log(`phase1 ${name}: exit=${r.res.code} malformed=${malformed.length} ${malformed[0] ? ':: ' + malformed[0].split('\n')[0] : ''}`);
  }
  // 基线（不带任何角色文件）作为对照
  const base = await runWithStub(stub, [], null, cwd);
  results['baseline-no-role-file'] = { cmd: base.cmd, exitCode: base.res.code, malformedWarnings: base.msgs.filter((m) => /agent role/i.test(m)).length, acceptedSilently: true };
  stub.close();
  return results;
}

// ---------------------------------------------------------------- 阶段② 请求体抓取（角色表）
function roleTableFromRequest(capturePath) {
  const body = JSON.parse(readFileSync(capturePath, 'utf8'));
  const grp = (body.tools || []).find((t) => t && t.type === 'namespace' && t.name === 'collaboration');
  const tool = grp && grp.tools.find((x) => x.name === 'spawn_agent');
  const desc = tool?.parameters?.properties?.agent_type?.description || '(spawn_agent 无 agent_type 参数)';
  const idx = desc.indexOf('Available roles:');
  return { raw: desc, rolesBlock: idx >= 0 ? desc.slice(idx) : null };
}
function explorerEntry(rolesBlock) {
  if (!rolesBlock) return null;
  const i = rolesBlock.indexOf('\nexplorer: {');
  if (i < 0) return null;
  const j = rolesBlock.indexOf('\n}\n', i);
  return rolesBlock.slice(i + 1, j > 0 ? j + 2 : undefined).trim();
}
async function phaseCaptureRequest(dir, cwd) {
  const stub = await startStub('capture');
  const out = {};
  // 基线：只挂自定义占位角色（保证 agent_type 参数存在），explorer 仍是内置定义
  const dummy = join(dir, 'D-custom-no-instr.toml');
  const cap1 = join(dir, 'baseline.request.json');
  const b = await runWithStub(stub, ['-c', `agents.cs-probe-role.config_file='${dummy}'`], cap1, cwd);
  const t1 = roleTableFromRequest(cap1);
  out.baseline = { cmd: b.cmd, requestPath: cap1, explorerRole: explorerEntry(t1.rolesBlock), rolesBlock: t1.rolesBlock };
  // A 变体：覆盖 explorer
  const aFile = join(dir, 'A-no-instructions.toml');
  const cap2 = join(dir, 'A.request.json');
  const a = await runWithStub(stub, ['-c', `agents.explorer.config_file='${aFile}'`], cap2, cwd);
  const t2 = roleTableFromRequest(cap2);
  out['A-no-instructions'] = { cmd: a.cmd, requestPath: cap2, explorerRole: explorerEntry(t2.rolesBlock), rolesBlock: t2.rolesBlock };
  stub.close();
  return out;
}

// ---------------------------------------------------------------- 阶段③ 真实 spawn（子会话 rollout 对照）
const DEV_HEAD = 110;
function childRolloutSummary(file) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  const models = new Set();
  const devs = [];
  for (const l of lines) {
    let o; try { o = JSON.parse(l); } catch { continue; }
    const p = o.payload || {};
    if (o.type === 'turn_context' && p.model) models.add(p.model);
    if (p.type === 'message' && p.role === 'developer') devs.push((p.content || []).map((c) => c.text || '').join(' ').replace(/\s+/g, ' '));
  }
  const raw = lines.join('\n');
  return {
    rollout: file,
    models: [...models],
    developerMessageCount: devs.length,
    developerHeads: devs.map((t) => t.slice(0, DEV_HEAD)),
    hasProbeInstr: raw.includes('PROBE-INSTR-9c2d'),
    hasProbeDesc: raw.includes(MARK.A) || raw.includes(MARK.B),
    hasMultiAgentRoleBlock: raw.includes('<multi_agent_role>'),
    hasSubagentFraming: raw.includes('You are an agent in a team of agents'),
  };
}
function listRollouts() {
  const root = join(CODEX_HOME, 'sessions');
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.jsonl')) out.push(p);
    }
  };
  if (existsSync(root)) walk(root);
  return out;
}
async function findChildRollout(parentId, sinceMs, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const f of listRollouts()) {
      try {
        if (statSync(f).mtimeMs < sinceMs) continue;
        const head = readFileSync(f, 'utf8').slice(0, 4000);
        if (head.includes(`"parent_thread_id":"${parentId}"`) && head.includes('"agent_role"')) return f;
      } catch { /* 文件被并发改写，忽略 */ }
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  return null;
}
async function spawnOnce(dir, cwd, { name, roleArgs, prompt }) {
  const since = Date.now();
  const started = await run(CODEX_BIN, ['exec', '--json', '--skip-git-repo-check', '-s', 'read-only', '-C', cwd, ...roleArgs, prompt], TIMEOUT_MS);
  writeFileSync(join(dir, name + '.exec.out.jsonl'), started.out, 'utf8');
  const threadId = (jsonLines(started.out).find((o) => o.type === 'thread.started') || {}).thread_id;
  const malformed = jsonLines(started.out).map((o) => o.item?.message || o.payload?.item?.message || o.message).filter((m) => typeof m === 'string' && /agent role/i.test(m));
  let child = null;
  if (threadId) { const f = await findChildRollout(threadId, since); if (f) child = childRolloutSummary(f); }
  return { cmd: [CODEX_BIN, ...roleArgs, '<spawn-prompt>'].join(' '), prompt, parentThreadId: threadId ?? null, exitCode: started.code, elapsedMs: started.ms, malformedWarnings: malformed, parentFinalText: (jsonLines(started.out).filter((o) => o.item?.type === 'agent_message').map((o) => o.item.text).join(' | ') || '').slice(0, 300), child };
}
async function phaseSpawn(dir, cwd) {
  const prompt = "你必须调用 spawn_agent 工具（agent_type='explorer'，message 里只要求它回复 OK），等它返回后用一行汇报状态。";
  const dummy = join(dir, 'D-custom-no-instr.toml');
  const baseline = await spawnOnce(dir, cwd, { name: 'spawn-baseline', roleArgs: ['-c', `agents.cs-probe-role.config_file='${dummy}'`], prompt });
  const a = await spawnOnce(dir, cwd, { name: 'spawn-A', roleArgs: ['-c', `agents.explorer.config_file='${join(dir, 'A-no-instructions.toml')}'`], prompt });
  const b = await spawnOnce(dir, cwd, { name: 'spawn-B', roleArgs: ['-c', `agents.explorer.config_file='${join(dir, 'B-with-instructions.toml')}'`], prompt });
  return { baselineBuiltinExplorer: baseline, explorerWithAFile: a, explorerWithBFile: b };
}

// ---------------------------------------------------------------- 汇总判定
function verdict(p1, p2, p3) {
  const aStartup = p1['A-no-instructions'];
  const dStartup = p1['D-custom-no-instr'];
  const cStartup = p1['C-broken-toml'];
  const eStartup = p1['E-only-name'];
  const aRole = p2?.['A-no-instructions']?.explorerRole ?? null;
  const baseRole = p2?.baseline?.explorerRole ?? null;
  const aChild = p3?.explorerWithAFile?.child ?? null;
  const bChild = p3?.explorerWithBFile?.child ?? null;
  const baseChild = p3?.baselineBuiltinExplorer?.child ?? null;
  const fileConsumed = Boolean(aRole && aRole.includes(MARK.A) && /model is set to/.test(aRole));
  const aIgnores = !aStartup?.acceptedSilently;
  let answer, confidence, notes = [];
  let childDiff = null;
  if (aIgnores) { answer = 'a'; confidence = 0.9; notes.push('A 变体在启动期即报 "Ignoring malformed agent role definition"，覆盖被丢弃'); }
  else if (fileConsumed) {
    answer = 'b';
    confidence = aChild && baseChild ? 0.95 : 0.8;
    notes.push('A 变体启动期无 "Ignoring malformed" 告警 → 文件被接受（非 a）');
    notes.push('spawn_agent 工具的 Available roles 里 explorer 的 description/model 来自我们的文件 → 文件确实被消费');
    if (aChild && baseChild) {
      // <model_switch> 等是「子代理模型与父模型不同」时注入的易变项，与角色指令无关，比较前剔除
      const norm = (heads) => heads.filter((h) => !/^<(model_switch|current_time_reminder|environments_instructions)>/.test(h));
      const baseH = norm(baseChild.developerHeads), aH = norm(aChild.developerHeads);
      childDiff = {
        missingInA: baseH.filter((h) => !aH.includes(h)),
        extraInA: aH.filter((h) => !baseH.includes(h)),
      };
      childDiff.cleared = childDiff.missingInA.length > 0;
      childDiff.roleTextAdded = childDiff.extraInA.some((h) => /PROBE-INSTR|PROBE-OK/.test(h));
      notes.push(childDiff.cleared
        ? 'A 变体子代理上下文的 developer 消息比内置基线少 —— 疑似命中 c，需人工复核：' + JSON.stringify(childDiff.missingInA.map((h) => h.slice(0, 60)))
        : 'A 变体子代理 developer 消息（剔除 <model_switch> 等易变项后）与内置基线逐条一致 → 没有指令被清空（非 c）');
      if (childDiff.extraInA.length) notes.push('A 变体相对基线多出的 developer 消息：' + JSON.stringify(childDiff.extraInA.map((h) => h.slice(0, 60))));
      notes.push('A 变体子代理回合实际模型 = ' + String(aChild.models.slice(-1)[0]) + '（rollout turn_context 序列 ' + JSON.stringify(aChild.models) + '，内置基线为 ' + JSON.stringify(baseChild.models) + '）→ 文件里的 model 确实生效');
      if (childDiff.cleared || childDiff.roleTextAdded) { answer = 'c'; confidence = 0.6; }
    } else {
      notes.push('未跑 --spawn：指令是否被清空未能直接观测（默认零成本模式只覆盖校验与角色表）');
    }
    if (bChild) notes.push(bChild.hasProbeInstr ? 'B 变体（含 developer_instructions）子代理上下文里出现该指令文本 → 指令字段确实是「写了才注入」'
      : 'B 变体子代理上下文未出现指令文本 —— 需要人工复核');
  } else { answer = 'unknown'; confidence = 0.3; notes.push('未观测到角色表消费证据，需人工检查原始产物'); }
  return {
    answer,
    confidence,
    evidence: {
      'A-no-instructions@startup': aStartup ? { malformedWarnings: aStartup.malformedWarnings, firstWarning: aStartup.firstWarning, acceptedSilently: aStartup.acceptedSilently } : null,
      'D-custom-no-instr@startup': dStartup ? { malformedWarnings: dStartup.malformedWarnings, acceptedSilently: dStartup.acceptedSilently } : null,
      'C-broken-toml@startup': cStartup ? { malformedWarnings: cStartup.malformedWarnings, firstWarning: cStartup.firstWarning } : null,
      'E-only-name@startup': eStartup ? { malformedWarnings: eStartup.malformedWarnings, firstWarning: eStartup.firstWarning } : null,
      explorerRole_baseline: baseRole,
      explorerRole_withAFile: aRole,
      childContext_baseline: baseChild ? { models: baseChild.models, developerHeads: baseChild.developerHeads } : null,
      childContext_A: aChild ? { models: aChild.models, developerHeads: aChild.developerHeads } : null,
      childContext_B: bChild ? { models: bChild.models, developerHeads: bChild.developerHeads } : null,
      childDiff_A_vs_baseline: childDiff,
    },
    notes,
  };
}

// ---------------------------------------------------------------- main
const cwd = optValue('--cwd', process.cwd());
const dir = mkdtempSync(join(tmpdir(), 'codex-agent-role-'));
log('temp dir:', dir);
log('codex bin:', CODEX_BIN);
if (!existsSync(CODEX_BIN) && CODEX_BIN !== 'codex') { console.error(JSON.stringify({ ok: false, error: 'codex binary not found', codexBin: CODEX_BIN })); process.exit(2); }
const versionRes = await run(CODEX_BIN, ['--version'], 30000);
const payload = { probe: 'codex-agent-role-config-file', codexBin: CODEX_BIN, codexVersion: versionRes.out.trim() || versionRes.err.trim(), cwd, tempDir: dir, overrideModel: OVERRIDE_MODEL };
try {
  for (const [name, v] of Object.entries(variants())) writeFileSync(join(dir, name + '.toml'), v.body, 'utf8');
  payload.phase1_startupValidation = await phaseStartup(dir, cwd);
  payload.phase2_requestCapture = await phaseCaptureRequest(dir, cwd);
  if (ROLLOUT_REUSE.length === 3) {
    const [rb, ra, rB] = ROLLOUT_REUSE.map((f) => childRolloutSummary(f));
    payload.phase3_spawnComparison = { mode: 'rollout-reuse', baselineBuiltinExplorer: { child: rb }, explorerWithAFile: { child: ra }, explorerWithBFile: { child: rB } };
  } else {
    payload.phase3_spawnComparison = WITH_SPAWN ? await phaseSpawn(dir, cwd) : null;
  }
  payload.verdict = verdict(payload.phase1_startupValidation, payload.phase2_requestCapture, payload.phase3_spawnComparison);
  payload.ok = true;
} catch (e) {
  payload.ok = false;
  payload.error = String(e && e.stack ? e.stack : e);
} finally {
  if (!KEEP) { try { rmSync(dir, { recursive: true, force: true }); payload.tempDir = '(cleaned)'; } catch { /* ignore */ } }
}
console.log(JSON.stringify(payload, null, 2));
process.exit(payload.ok ? 0 : 2);
