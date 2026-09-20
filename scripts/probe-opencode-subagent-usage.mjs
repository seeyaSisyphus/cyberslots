/**
 * probe-opencode-subagent-usage.mjs — 判定 **opencode 子代理（task 工具）的 token
 * 用量是否可归到父回合**，以及子会话消息是否自报模型。
 *
 * 背景：2026-09-21 审计发现 —— opencode 的子代理跑在**独立子会话**里（有独立
 * sessionID），适配器 `onChildSse` / `onChildPart` 明确只处理 text/reasoning/tool，
 * 子会话的 `step-finish`（唯一带 tokens 的 part）落进 `default: return`；
 * 代码注释写「子代理有自己的回合与 token 账」，但那份账**在全仓并不存在**
 * （SessionManager 的统计只吃 turn_end 行的 usage）。于是子代理烧掉的 token
 * 在总计里整笔消失 —— 与用户报的 claude 那个问题同类，但更彻底（claude 至少
 * 卡上有数字，opencode 连卡上都没有）。
 *
 * 本探针用真机把三件事钉死（修复的依据）：
 *   ① 子会话的 `message.part.updated(step-finish)` 是否真的带 tokens，
 *      且**不**会到达父会话监听器（hub 按 sessionID 分发）；
 *   ② 子会话的 assistant 消息 info 是否自报 `modelID`/`providerID`
 *      （决定子代理用量能否按模型分账，而不是笼统算进主模型）；
 *   ③ 父/子两边 step-finish 的 token 口径（input 是否含 cache、output 是否含 reasoning）。
 *
 * 用法：node scripts/probe-opencode-subagent-usage.mjs [--timeout-ms N]
 * 产物：.dev/probe-opencode-subagent/events.jsonl（全量 SSE NDJSON）+ stdout 报告
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import { createWriteStream, mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const OUT_DIR = join(ROOT, '.dev', 'probe-opencode-subagent');
mkdirSync(OUT_DIR, { recursive: true });
const log = createWriteStream(join(OUT_DIR, 'events.jsonl'), { flags: 'w' });

const argv = process.argv.slice(2);
const argOf = (n) => {
  const i = argv.indexOf(n);
  return i >= 0 ? argv[i + 1] : undefined;
};
const TIMEOUT_MS = Number(argOf('--timeout-ms') ?? 6 * 60_000);

const t0 = Date.now();
const ts = () => Date.now() - t0;
const say = (...a) => console.log(`[+${(ts() / 1000).toFixed(1)}s]`, ...a);

const port = await new Promise((resolve, reject) => {
  const srv = createServer();
  srv.once('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const p = srv.address().port;
    srv.close(() => resolve(p));
  });
});
const password = randomBytes(16).toString('hex');
const authHeader = { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` };
const cwd = mkdtempSync(join(tmpdir(), 'probe-oc-sub-'));

const child = spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', String(port)], {
  shell: true,
  windowsHide: true,
  cwd,
  env: { ...process.env, OPENCODE_SERVER_PASSWORD: password },
  stdio: ['ignore', 'pipe', 'pipe'],
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', (d) => process.stderr.write('[serve:err] ' + String(d).slice(0, 300)));

const baseUrl = await new Promise((resolve, reject) => {
  let buf = '';
  const timer = setTimeout(() => reject(new Error('等待就绪行超时(30s)。stdout:\n' + buf)), 30_000);
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d;
    const m = buf.match(/listening on\s+(https?:\/\/[^\s]+)/);
    if (m) {
      clearTimeout(timer);
      resolve(m[1]);
    }
  });
}).catch((err) => {
  console.error('[probe] FAIL:', err.message);
  process.exit(1);
});
say('serve 就绪 =', baseUrl);

const api = async (path, init = {}) => {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: { Accept: 'application/json', ...authHeader, 'x-opencode-directory': cwd, ...(init.headers ?? {}) },
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, json };
};

// ---- 选模型：`--model provider/model` 优先；否则免费模型（与 probe-opencode.mjs 同口径）
const cfgProviders = await api('/config/providers');
let pick;
const forced = argOf('--model');
if (forced) {
  const i = forced.indexOf('/');
  if (i > 0) pick = { providerID: forced.slice(0, i), modelID: forced.slice(i + 1) };
}
if (!pick) {
  for (const p of cfgProviders.json?.providers ?? []) {
    for (const [mid, m] of Object.entries(p.models ?? {})) {
      if ((m.cost?.input ?? 1) === 0) {
        pick = { providerID: p.id, modelID: mid };
        break;
      }
    }
    if (pick) break;
  }
}
if (!pick) {
  const p0 = (cfgProviders.json?.providers ?? [])[0];
  const mid = Object.keys(p0?.models ?? {})[0];
  if (p0 && mid) pick = { providerID: p0.id, modelID: mid };
}
say('选用模型 =', pick ? `${pick.providerID}/${pick.modelID}` : '(无可用模型)');
if (!pick) process.exit(1);

// ---- 建 session + SSE
const created = await api('/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
const sessionID = created.json?.id;
say('sessionID =', sessionID);
if (!sessionID) process.exit(1);

/** sessionID → { messages: Map<msgId, info>, stepFinish: [], partTypes: Set } */
const bySession = new Map();
const rec = (sid) => {
  let v = bySession.get(sid);
  if (!v) {
    v = { messages: new Map(), stepFinish: [], partTypes: new Set(), messageInfoKeys: new Set() };
    bySession.set(sid, v);
  }
  return v;
};

const sseController = new AbortController();
const sseDone = (async () => {
  const res = await fetch(`${baseUrl}/event`, {
    headers: { Accept: 'text/event-stream', ...authHeader, 'x-opencode-directory': cwd },
    signal: sseController.signal,
  });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true }).replace(/\r\n/g, '\n');
    let idx;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const dataLine = block
        .split('\n')
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .join('');
      if (!dataLine) continue;
      let evt;
      try {
        evt = JSON.parse(dataLine);
      } catch {
        continue;
      }
      log.write(JSON.stringify({ t: ts(), ...evt }) + '\n');
      observe(evt);
    }
  }
})().catch((e) => {
  if (e.name !== 'AbortError') say('SSE error:', e.message);
});

let childSessionSeen = new Set();
function observe(evt) {
  const props = evt.properties ?? {};
  if (evt.type === 'message.updated') {
    const info = props.info ?? {};
    const sid = String(info.sessionID ?? '');
    if (!sid || info.role !== 'assistant') return;
    const v = rec(sid);
    v.messages.set(String(info.id ?? ''), info);
    for (const k of Object.keys(info)) v.messageInfoKeys.add(k);
    if (sid !== sessionID && !childSessionSeen.has(sid)) {
      childSessionSeen.add(sid);
      say(`★ 发现子会话 ${sid.slice(-8)} —— assistant info 字段: ${Object.keys(info).join(',')}`);
      say(`   modelID=${info.modelID ?? '(无)'} providerID=${info.providerID ?? '(无)'} tokens=${JSON.stringify(info.tokens ?? null)}`);
    }
    return;
  }
  if (evt.type === 'message.part.updated') {
    const part = props.part ?? {};
    const sid = String(part.sessionID ?? '');
    if (!sid) return;
    const v = rec(sid);
    v.partTypes.add(String(part.type ?? ''));
    if (part.type === 'step-finish') {
      const entry = { sid, msgId: String(part.messageID ?? ''), tokens: part.tokens ?? null, cost: part.cost ?? null };
      v.stepFinish.push(entry);
      if (sid !== sessionID) {
        say(`★ 子会话 step-finish tokens=${JSON.stringify(entry.tokens)} cost=${entry.cost}`);
      }
    }
  }
}

// ---- prompt：强制一次 task 子代理调用
const PROMPT =
  argOf('--prompt') ??
  '只做一件事：调用一次 task 工具（subagent_type 用 "general"），让它列出当前目录下的文件名。' +
    '拿到结果后只回复一个词 DONE，不要再调用其它工具。';
await api(`/session/${sessionID}/prompt_async`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ parts: [{ type: 'text', text: PROMPT }], model: { providerID: pick.providerID, modelID: pick.modelID } }),
})
  .catch(async () => api(`/session/${sessionID}/message`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ parts: [{ type: 'text', text: PROMPT }], model: { providerID: pick.providerID, modelID: pick.modelID } }),
  }))
  .then((r) => say('prompt →', r.status));

// ---- 收尾报告
async function report() {
  console.log('\n================ 报告 ================');
  const msgSum = (t) => (t ? { input: t.input ?? 0, output: t.output ?? 0, reasoning: t.reasoning ?? 0, cacheRead: t.cache?.read ?? 0, cacheWrite: t.cache?.write ?? 0 } : null);
  const sumOf = (arr) =>
    arr.reduce(
      (a, e) => ({
        input: a.input + (e.tokens?.input ?? 0),
        output: a.output + (e.tokens?.output ?? 0),
        reasoning: a.reasoning + (e.tokens?.reasoning ?? 0),
        cacheRead: a.cacheRead + (e.tokens?.cache?.read ?? 0),
        cacheWrite: a.cacheWrite + (e.tokens?.cache?.write ?? 0),
      }),
      { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 },
    );
  for (const [sid, v] of bySession) {
    const role = sid === sessionID ? '父会话' : '子会话';
    console.log(`\n[${role} ${sid.slice(-8)}] part 类型: ${[...v.partTypes].sort().join(',')}`);
    console.log(`  assistant info 字段: ${[...v.messageInfoKeys].sort().join(',') || '(无)'}`);
    for (const [mid, info] of v.messages) {
      console.log(`  msg ${mid.slice(-8)}: modelID=${info.modelID ?? '(无)'} providerID=${info.providerID ?? '(无)'} tokens=${JSON.stringify(msgSum(info.tokens))} cost=${info.cost ?? '(无)'}`);
    }
    console.log(`  step-finish 条数 = ${v.stepFinish.length}；逐条之和 = ${JSON.stringify(sumOf(v.stepFinish))}`);
  }
  // 父会话监听器是否收到子会话事件（hub 分发口径）
  const parent = bySession.get(sessionID);
  console.log('\n================ 判定 ================');
  const childSids = [...bySession.keys()].filter((s) => s !== sessionID);
  if (!childSids.length) {
    console.log('INCONCLUSIVE —— 本回合没有子代理（模型没调 task 工具）。');
  } else {
    const childStep = childSids.flatMap((s) => bySession.get(s).stepFinish);
    const childTok = childStep.reduce((a, e) => a + (e.tokens?.input ?? 0) + (e.tokens?.output ?? 0) + (e.tokens?.reasoning ?? 0) + (e.tokens?.cache?.read ?? 0) + (e.tokens?.cache?.write ?? 0), 0);
    console.log(`子会话数 = ${childSids.length}；子会话 step-finish = ${childStep.length} 条，总 token = ${childTok}`);
    console.log(childTok > 0
      ? '(A) 子代理用量**可归账**：子会话 step-finish 带 tokens —— 适配器接上即可并入父回合。'
      : '(B) 子会话 step-finish **无 tokens** —— 需另找用量来源（消息级 tokens？）。');
    const hasModel = childSids.some((s) => [...bySession.get(s).messages.values()].some((m) => m.modelID));
    console.log(hasModel
      ? '(C) 子会话消息自报 modelID/providerID → 子代理用量**可按模型分账**。'
      : '(D) 子会话消息**不自报模型** → 只能归到父回合总量，无法分账。');
    console.log('注：父会话监听器收到的 part 里，sessionID 是否曾出现子会话？（见上方 [父会话] 段的 part 类型与 events.jsonl 的 sessionID 字段）');
  }
  log.end();
  child.kill();
  process.exit(0);
}

setTimeout(() => {
  say('等待窗口结束，输出报告');
  void report();
}, Number(argOf('--wait-ms') ?? 120_000));
setTimeout(() => {
  say('硬超时兜底');
  void report();
}, TIMEOUT_MS);
