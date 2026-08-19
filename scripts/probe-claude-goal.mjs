/**
 * probe-claude-goal.mjs — 实测 Claude Code `/goal` 斜杠命令的语义，判断能否
 * 映射到本程序的 goal 抽象（codex 式引擎原生自主目标：跨回合自驱 +
 * 预算/用量追踪 + active/paused/complete 生命周期 + goal.update 推送）。
 *
 * 观察点：
 *   1. `/goal <objective>` 是否被接受，返回什么（是否有结构化 goal 对象）
 *   2. 设 goal 后，后续普通回合结束时引擎是否「自主继续」推进目标（codex 式）
 *      —— 即 result 后是否自发新 turn，还是老实停在 idle 等用户
 *   3. 是否有任何带 tokensUsed/budget/status 的 goal 进度信号
 *   4. `/goal` 无参 / `/goal clear` 等控制形态
 */

import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const CWD = mkdtempSync(join(tmpdir(), 'probe-goal2-'));

function spawnClaude() {
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-prompt-tool', 'stdio', '--model', 'haiku', '--permission-mode', 'bypassPermissions'];
  const CLI = process.env.CLAUDE_CLI ?? 'claude'; // 入口可用 CLAUDE_CLI 覆盖（如 ccode 等自定义 shim）
const c = spawn(CLI, args, { cwd: CWD, shell: true, stdio: ['pipe', 'pipe', 'pipe'] });
  c.stderr.setEncoding('utf8');
  c.stderr.on('data', () => {});
  return c;
}

const c = spawnClaude();
let buf = '';
let resolveTurn;
let turnText = '';
let toolNames = [];
let selfTurns = 0; // 未经我方 prompt 就自发的 result 计数
let awaitingUser = true; // 当前是否在等我方输入

c.stdout.setEncoding('utf8');
c.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const l = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!l) continue;
    let o;
    try { o = JSON.parse(l); } catch { continue; }
    handle(o);
  }
});

function handle(o) {
  if (o.type === 'system' && o.subtype === 'init') {
    // 扫描 init 里任何 goal 相关字段
    const gk = Object.keys(o).filter((k) => /goal/i.test(k));
    if (gk.length) console.log('  init goal 字段:', JSON.stringify(gk.map((k) => [k, o[k]])));
  } else if (o.type === 'stream_event' && o.event?.type === 'content_block_delta') {
    const dd = o.event.delta ?? {};
    if (dd.type === 'text_delta') turnText += dd.text;
  } else if (o.type === 'assistant' && Array.isArray(o.message?.content)) {
    for (const b of o.message.content) {
      if (b.type === 'tool_use') toolNames.push(b.name);
    }
  } else if (o.type === 'result') {
    // 扫描 result 里任何 goal 字段
    const gk = Object.keys(o).filter((k) => /goal/i.test(k));
    console.log(`  [result] subtype=${o.subtype} 正文="${turnText.trim().slice(0, 100)}" 工具=[${toolNames.join(',')}]${gk.length ? ' goal字段=' + JSON.stringify(gk) : ''}`);
    turnText = '';
    toolNames = [];
    if (resolveTurn) { const r = resolveTurn; resolveTurn = undefined; r(); }
    else { selfTurns++; console.log(`  ⚠ 检测到自发 result（非我方 prompt 触发），累计 ${selfTurns}`); }
  }
}

const send = (obj) => c.stdin.write(JSON.stringify(obj) + '\n');
const userMsg = (text) => ({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } });
const turn = (fn) => new Promise((res) => { resolveTurn = res; fn(); });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function run() {

  // ──────────────────────────────────────────────────────────
  console.log('\n===== 1) /goal <objective> 设定目标 =====');
  await turn(() => send(userMsg('/goal 在当前目录创建 a.txt 内容 1、b.txt 内容 2、c.txt 内容 3，三个文件都建好才算完成')));

  console.log('\n===== 2) 设 goal 后发一条无关小问题，观察是否自主推进目标 =====');
  await turn(() => send(userMsg('顺便告诉我 1+1 等于几')));

  console.log('\n===== 3) 静置 8s，观察引擎是否自发继续推进目标（codex 式自驱） =====');
  await wait(8000);

  // ──────────────────────────────────────────────────────────
  // 探测点 A：/goal clear 语法（试 /goal clear 与 /goal 无参，观察哪种清空 goal）
  console.log('\n===== A) /goal clear 清空语法探测 =====');
  await turn(() => send(userMsg('/goal clear')));
  console.log('  → /goal clear 回合完成（是否报错/当文本处理见上方 result 正文）');
  await wait(2000);

  console.log('\n===== 4) /goal 无参（查看当前目标状态 / 清空语法候选） =====');
  await turn(() => send(userMsg('/goal')));
  console.log('  → /goal 无参回合完成（是否返回当前 goal 摘要、或已无 goal）');

  // ──────────────────────────────────────────────────────────
  // 探测点 B：会话 id 拿到后（result 事件里 session_id 回填），--resume 后 goal 是否留存
  // session_id 在 handle 的 result 事件里通过 c.stdout on data 解析；
  // 这里简单从 spawnClaude 本身拿 —— claude headless result 携带 session_id。
  console.log('\n===== B) --resume 后 goal 状态留存测试 =====');
  // 先新建一个会话并设 goal，记下 session_id
  const c2 = spawnClaude();
  let c2SessionId = '';
  let c2Buf = '';
  let c2Resolve;
  c2.stdout.setEncoding('utf8');
  c2.stdout.on('data', (d) => {
    c2Buf += d;
    let i;
    while ((i = c2Buf.indexOf('\n')) >= 0) {
      const l = c2Buf.slice(0, i).trim();
      c2Buf = c2Buf.slice(i + 1);
      if (!l) continue;
      let o;
      try { o = JSON.parse(l); } catch { continue; }
      if (o.type === 'result' && o.session_id) c2SessionId = String(o.session_id);
      if (o.type === 'result' && c2Resolve) { const r = c2Resolve; c2Resolve = undefined; r(); }
    }
  });
  c2.stderr.setEncoding('utf8'); c2.stderr.on('data', () => {});
  const sendC2 = (obj) => c2.stdin.write(JSON.stringify(obj) + '\n');
  const turnC2 = (fn) => new Promise((res) => { c2Resolve = res; fn(); });
  // 在新会话设 goal
  await turnC2(() => sendC2(userMsg('/goal 用 10 步完成测试任务（--resume 留存测试用）')));
  console.log(`  c2 goal 已设, session_id = ${c2SessionId || '(未捕获)'}`);
  await wait(1000);
  c2.stdin.end(); c2.kill();

  if (c2SessionId) {
    // --resume 后发 /goal 无参，看引擎是否仍持有 goal 状态
    const args3 = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--verbose', '--permission-prompt-tool', 'stdio', '--model', 'haiku',
      '--permission-mode', 'bypassPermissions', '--resume', c2SessionId];
    const c3 = spawn('claude', args3, { cwd: CWD, shell: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let c3Buf = '', c3Text = '', c3Resolve;
    c3.stdout.setEncoding('utf8');
    c3.stdout.on('data', (d) => {
      c3Buf += d;
      let i;
      while ((i = c3Buf.indexOf('\n')) >= 0) {
        const l = c3Buf.slice(0, i).trim();
        c3Buf = c3Buf.slice(i + 1);
        if (!l) continue;
        let o;
        try { o = JSON.parse(l); } catch { continue; }
        const dd = o.event?.delta ?? {};
        if (o.type === 'stream_event' && dd.type === 'text_delta') c3Text += dd.text;
        if (o.type === 'result' && c3Resolve) { const r = c3Resolve; c3Resolve = undefined; r(); }
      }
    });
    c3.stderr.setEncoding('utf8'); c3.stderr.on('data', () => {});
    const sendC3 = (obj) => c3.stdin.write(JSON.stringify(obj) + '\n');
    const turnC3 = (fn) => new Promise((res) => { c3Resolve = res; fn(); });
    await turnC3(() => sendC3(userMsg('/goal')));
    console.log(`  --resume 后 /goal 无参回应：「${c3Text.trim().slice(0, 200)}」`);
    const goalMentioned = /goal|目标|任务/i.test(c3Text);
    console.log(`  ★ goal 留存判定：${goalMentioned ? 'YES（/goal 无参回应提及目标，Stop hook 会话级留存）' : 'NO（无 goal 信息，需重注 objective）'}`);
    c3.stdin.end(); c3.kill();
  } else {
    console.log('  ⚠ 未捕获 c2 session_id，跳过 --resume 测试');
  }

  // ──────────────────────────────────────────────────────────
  console.log('\n========== 判定依据 ==========');
  console.log(`自发回合数（非我方 prompt 触发的 result）= ${selfTurns}`);
  console.log('若 >0 且伴随目标相关工具活动 → 有 codex 式自主推进；若 =0 → /goal 只是上下文提示，非自驱引擎目标');
  console.log('A：/goal clear 语法（观察 result 正文是否有清除确认，或报 unknown command）');
  console.log('B：--resume 后 goal 留存（见上方输出）');

  c.stdin.end();
  try { c.kill(); } catch { /* ignore */ }
  process.exit(0);
}

run().catch((e) => { console.error(e); process.exit(1); });
setTimeout(() => { console.log('\n[GLOBAL TIMEOUT]'); process.exit(0); }, 150000);
