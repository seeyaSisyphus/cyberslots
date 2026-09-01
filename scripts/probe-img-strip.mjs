/**
 * 历史图片 cache-aware 剥离探针 — headless 验证 ai-server 两个 proxy 的迟滞批量剥离：
 *   - codex-server.js: Responses 直通路由 + Responses→Chat 转换路由（单点 stripOldImagesFromInput）
 *   - openai-server.js: Chat Completions 透传（stripOldImagesFromMessages）
 *
 * 架构：本地 h2 假上游（只收 body 并回罐装响应）+ 真实 spawn 两个 proxy 进程，
 * 断言「上游实际收到的请求体」里的图片 part 数量/位置/占位文案。
 *
 * 覆盖：双路由、扁平/嵌套 input_image、function_call_output.output 容器、
 *       迟滞阈值（>KEEP+BATCH 才剥）、placeholder 幂等/字节稳定无序号、keepN 钳位 ≥1。
 *
 * Usage: node scripts/probe-img-strip.mjs
 */

import { spawn } from 'node:child_process';
import http from 'node:http';
import http2 from 'node:http2';
import { connect } from 'node:net';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PLACEHOLDER = '[更早的截图已移除]';
const results = [];
const log = (...a) => console.log('[probe]', ...a);

const UPSTREAM_PORT = 3950;
const CODEX_PORT = 3951;
const OPENAI_PORT = 3952;
const CODEX_CLAMP_PORT = 3953;

// ------------------------------------------------------------------ 假上游

const captured = [];
const CHAT_RESP = {
  id: 'chatcmpl_probe', object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
};
const RESP_RESP = {
  id: 'resp_probe', object: 'response', status: 'completed', output: [],
  usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
};

function startFakeUpstream(port) {
  const server = http2.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch {}
      captured.push({ path: req.url, body });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.url.includes('/chat/completions') ? CHAT_RESP : RESP_RESP));
    });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server)));
}

// ------------------------------------------------------------------ proxy 进程

function startFront(entry, portEnvName, port, extraEnv = {}) {
  const upstream = `http://127.0.0.1:${UPSTREAM_PORT}/v1`;
  const child = spawn(process.execPath, [join(ROOT, 'resources', 'ai-server', entry)], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      [portEnvName]: String(port),
      KIMI_OPENAI_BASE_URL: upstream,
      KIMI_API_KEY: 'probe',
      MINIMAX_OPENAI_BASE_URL: upstream,
      MINIMAX_API_KEY: 'probe',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => process.stdout.write(`[${entry}] ${d}`));
  child.stderr.on('data', (d) => process.stderr.write(`[${entry}:err] ${d}`));
  return child;
}

async function waitPort(port, ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    const ok = await new Promise((resolve) => {
      const s = connect({ port, host: '127.0.0.1' }, () => { s.destroy(); resolve(true); });
      s.once('error', () => resolve(false));
      s.setTimeout(800, () => { s.destroy(); resolve(false); });
    });
    if (ok) return;
    if (Date.now() > deadline) throw new Error(`front on ${port} not ready`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

function postJson(port, path, obj) {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(obj));
    const req = http.request(
      { host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': data.length } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString() }));
      },
    );
    req.on('error', reject);
    req.setTimeout(15_000, () => req.destroy(new Error('post timeout')));
    req.end(data);
  });
}

// ------------------------------------------------------------------ 构造与断言 helper

const imgData = (n) => `data:image/png;base64,IMG${n}`;
const imgPart = (n, nested) =>
  nested
    ? { type: 'input_image', image_url: { url: imgData(n) } }
    : { type: 'input_image', image_url: imgData(n), detail: 'high' };
const textPart = (s) => ({ type: 'input_text', text: s });
const userMsg = (parts) => ({ type: 'message', role: 'user', content: parts });

function responsesBody(imagePartsPerMsg, model = 'MiniMax-M3') {
  return {
    model,
    stream: false,
    input: imagePartsPerMsg.map((parts) => userMsg(parts)),
  };
}

// 独立实现的全请求 part 收集器（与被测代码不同写法，避免同义反复）
function collectParts(body) {
  const parts = [];
  for (const item of body?.input ?? []) {
    if (!item || typeof item !== 'object') continue;
    if ((item.type === 'message' || item.type == null) && Array.isArray(item.content)) parts.push(...item.content);
    if (item.type === 'function_call_output' && Array.isArray(item.output)) parts.push(...item.output);
  }
  for (const msg of body?.messages ?? []) {
    if (msg && Array.isArray(msg.content)) parts.push(...msg.content);
  }
  return parts;
}

function imgMarker(part) {
  if (!part || (part.type !== 'input_image' && part.type !== 'image' && part.type !== 'image_url')) return null;
  const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
  const m = typeof url === 'string' ? url.match(/IMG(\d+)$/) : null;
  return m ? Number(m[1]) : null;
}

function isPlaceholder(part) {
  if (!part) return false;
  if (part.type === 'input_text') return part.text === PLACEHOLDER && Object.keys(part).length === 2;
  if (part.type === 'text') return part.text === PLACEHOLDER && Object.keys(part).length === 2;
  return false;
}

function summarize(body) {
  const parts = collectParts(body);
  return {
    markers: parts.map(imgMarker).filter((v) => v != null),
    placeholders: parts.filter(isPlaceholder).length,
    parts,
  };
}

function check(label, cond, detail) {
  results.push({ label, ok: !!cond, detail: detail ?? '' });
  log(`${cond ? 'PASS' : 'FAIL'}  ${label}${cond ? '' : `  -> ${detail}`}`);
}

async function sendAndCapture(port, path, body) {
  const mark = captured.length;
  const res = await postJson(port, path, body);
  if (res.status !== 200) throw new Error(`proxy status ${res.status}: ${res.text.slice(0, 200)}`);
  const got = captured.slice(mark);
  if (got.length !== 1 || !got[0].body) throw new Error(`upstream captured ${got.length} requests`);
  return got[0].body;
}

// ------------------------------------------------------------------ 用例

async function runCodexCases() {
  // C1 直通路由：7 张扁平图（跨 4 条消息，按图片计数）> 2+4 → 剥前 5 张留最近 2 张
  {
    const body = responsesBody([
      [textPart('看这张图'), imgPart(1), imgPart(2)],
      [imgPart(3)],
      [imgPart(4), imgPart(5)],
      [imgPart(6), imgPart(7)],
    ]);
    const up = await sendAndCapture(CODEX_PORT, '/v1/responses', body);
    const s = summarize(up);
    check('codex直通: 7图剥到2', s.placeholders === 5 && s.markers.length === 2 && s.markers[0] === 6 && s.markers[1] === 7,
      JSON.stringify({ markers: s.markers, placeholders: s.placeholders }));
    // C4 幂等：把上游实际收到的 body 原样重发 → 真实图片 2 张，低于阈值，不再剥
    const up2 = await sendAndCapture(CODEX_PORT, '/v1/responses', up);
    check('codex直通: 占位幂等且字节稳定', JSON.stringify(up2.input) === JSON.stringify(up.input), '二次过代理后 input 发生变化');
  }

  // C2 迟滞阈值：恰好 6 张（=KEEP+BATCH）→ 不剥
  {
    const body = responsesBody([[imgPart(1), imgPart(2), imgPart(3)], [imgPart(4), imgPart(5), imgPart(6)]]);
    const up = await sendAndCapture(CODEX_PORT, '/v1/responses', body);
    const s = summarize(up);
    check('codex直通: 6图(阈值内)不剥', s.placeholders === 0 && s.markers.length === 6,
      JSON.stringify({ markers: s.markers, placeholders: s.placeholders }));
  }

  // C3 混合容器：嵌套 input_image + function_call_output.output 里的图一起计数
  {
    const body = {
      model: 'MiniMax-M3',
      stream: false,
      input: [
        userMsg([imgPart(1), imgPart(2)]),
        { type: 'function_call', name: 'shot', call_id: 'c1', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c1', output: [textPart('done'), imgPart(3, true)] },
        userMsg([imgPart(4, true), imgPart(5)]),
        { type: 'function_call', name: 'shot', call_id: 'c2', arguments: '{}' },
        { type: 'function_call_output', call_id: 'c2', output: [imgPart(6), imgPart(7)] },
        userMsg([imgPart(8)]),
      ],
    };
    const up = await sendAndCapture(CODEX_PORT, '/v1/responses', body);
    const s = summarize(up);
    check('codex直通: 混合容器8图剥到2(留7/8)', s.placeholders === 6 && s.markers.length === 2 && s.markers[0] === 7 && s.markers[1] === 8,
      JSON.stringify({ markers: s.markers, placeholders: s.placeholders }));
    // 占位必须落在原容器原位：fco c1 的 output 末位、 fco c2 的 output 首位都被剥
    const fco1 = up.input[2].output;
    const fco2 = up.input[5].output;
    check('codex直通: 占位原位替换(function_call_output)',
      isPlaceholder(fco1[1]) && isPlaceholder(fco2[0]) && fco2.length === 2,
      JSON.stringify({ fco1, fco2 }));
  }

  // C5 迟滞批量序列：剥到 2 后，新增 4 张（总 6）不剥 → 再加 1 张（总 7）一次剥回 2
  {
    const turnA = await sendAndCapture(CODEX_PORT, '/v1/responses', responsesBody([[imgPart(1), imgPart(2), imgPart(3), imgPart(4), imgPart(5), imgPart(6), imgPart(7)]]));
    const turnBIn = { ...turnA, input: [...turnA.input, userMsg([imgPart(8), imgPart(9), imgPart(10), imgPart(11)])] };
    const turnB = await sendAndCapture(CODEX_PORT, '/v1/responses', turnBIn);
    const sB = summarize(turnB);
    check('codex迟滞: 剥后再+4图(总6)不剥', sB.placeholders === 5 && sB.markers.length === 6 && sB.markers[0] === 6 && sB.markers[5] === 11,
      JSON.stringify({ markers: sB.markers, placeholders: sB.placeholders }));
    const turnCIn = { ...turnB, input: [...turnB.input, userMsg([imgPart(12)])] };
    const turnC = await sendAndCapture(CODEX_PORT, '/v1/responses', turnCIn);
    const sC = summarize(turnC);
    check('codex迟滞: 再+1图(总7)剥回2(留11/12)', sC.placeholders === 10 && sC.markers.length === 2 && sC.markers[0] === 11 && sC.markers[1] === 12,
      JSON.stringify({ markers: sC.markers, placeholders: sC.placeholders }));
  }

  // C6 Chat 转换路由（kimi）：占位走 text，保留图走 image_url
  // 注意：全剥光的消息 hasImages=false，转换后 content 塌缩为纯字符串（占位文本在其中），
  // 只有仍含保留图的消息才是多模态数组 → 占位用全文出现次数断言
  {
    const body = responsesBody([[imgPart(1), imgPart(2), imgPart(3)], [imgPart(4), imgPart(5)], [imgPart(6), imgPart(7)]], 'kimi-for-coding');
    const up = await sendAndCapture(CODEX_PORT, '/v1/responses', body);
    const s = summarize(up);
    const users = (up.messages ?? []).filter((m) => m.role === 'user');
    const occ = JSON.stringify(up.messages).split(PLACEHOLDER).length - 1;
    const lastParts = Array.isArray(users.at(-1)?.content) ? users.at(-1).content : [];
    check('codex转chat: 7图剥到2(占位x5+image_url留6/7)',
      occ === 5 && s.markers.length === 2 && s.markers[0] === 6 && s.markers[1] === 7
        && lastParts.filter((p) => p?.type === 'image_url').length === 2
        && typeof users[0]?.content === 'string' && users[0].content.includes(PLACEHOLDER),
      JSON.stringify({ occ, markers: s.markers, lastTypes: lastParts.map((p) => p?.type) }));
  }

  // C7 keepN 钳位：KEEP=0/BATCH=1 实例 → keep 钳到 1，3 图剥到 1
  {
    const body = responsesBody([[imgPart(1), imgPart(2), imgPart(3)]]);
    const up = await sendAndCapture(CODEX_CLAMP_PORT, '/v1/responses', body);
    const s = summarize(up);
    check('codex钳位: KEEP=0→1, 3图剥到1', s.placeholders === 2 && s.markers.length === 1 && s.markers[0] === 3,
      JSON.stringify({ markers: s.markers, placeholders: s.placeholders }));
  }
}

async function runOpenaiCases() {
  const chatImg = (n) => ({ type: 'image_url', image_url: { url: imgData(n) } });
  const chatText = (t) => ({ type: 'text', text: t });
  const mkBody = (contents) => ({
    model: 'kimi-for-coding',
    stream: false,
    messages: [
      { role: 'system', content: 'sys' },
      ...contents.map((c) => ({ role: 'user', content: c })),
    ],
  });

  // O1 7 张图（一条消息多图）→ 剥前 5 张留最近 2 张
  {
    const up = await sendAndCapture(OPENAI_PORT, '/v1/chat/completions', mkBody([
      [chatText('a'), chatImg(1), chatImg(2), chatImg(3)],
      'plain string content', // 非数组 content 必须跳过不炸
      [chatImg(4), chatImg(5), chatImg(6), chatImg(7)],
    ]));
    const s = summarize(up);
    check('openai直通: 7图剥到2', s.placeholders === 5 && s.markers.length === 2 && s.markers[0] === 6 && s.markers[1] === 7,
      JSON.stringify({ markers: s.markers, placeholders: s.placeholders }));
    // O3 幂等：重发上游收到的 body → 不再剥且字节稳定
    const up2 = await sendAndCapture(OPENAI_PORT, '/v1/chat/completions', up);
    check('openai直通: 占位幂等且字节稳定', JSON.stringify(up2.messages) === JSON.stringify(up.messages), '二次过代理后 messages 发生变化');
  }

  // O2 恰好 6 张 → 不剥
  {
    const up = await sendAndCapture(OPENAI_PORT, '/v1/chat/completions', mkBody([
      [chatImg(1), chatImg(2), chatImg(3)],
      [chatImg(4), chatImg(5), chatImg(6)],
    ]));
    const s = summarize(up);
    check('openai直通: 6图(阈值内)不剥', s.placeholders === 0 && s.markers.length === 6,
      JSON.stringify({ markers: s.markers, placeholders: s.placeholders }));
  }
}

// ------------------------------------------------------------------ main

const upstream = await startFakeUpstream(UPSTREAM_PORT);
const fronts = [
  startFront('codex-server.js', 'CODEX_PORT_OVERRIDE', CODEX_PORT),
  startFront('openai-server.js', 'OPENAI_PORT_OVERRIDE', OPENAI_PORT),
  startFront('codex-server.js', 'CODEX_PORT_OVERRIDE', CODEX_CLAMP_PORT, { CYBERSLOTS_IMG_KEEP: '0', CYBERSLOTS_IMG_BATCH: '1' }),
];

try {
  await Promise.all([waitPort(CODEX_PORT, 10_000), waitPort(OPENAI_PORT, 10_000), waitPort(CODEX_CLAMP_PORT, 10_000)]);
  await runCodexCases();
  await runOpenaiCases();
} catch (err) {
  results.push({ label: 'probe-fatal', ok: false, detail: err.message });
  log('FATAL', err.message);
} finally {
  for (const f of fronts) f.kill();
  upstream.close();
}

console.log('\n================= RESULTS =================');
for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.label}  ${r.ok ? '' : r.detail}`);
process.exit(results.every((r) => r.ok) ? 0 : 1);
