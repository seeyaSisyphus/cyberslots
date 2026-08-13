/**
 * probe-claude-subagents.mjs — 实测多后台 subagent（Task run_in_background）的
 * stream-json 事件数据结构与时序（cyberslots 子代理状态错乱排查用）。
 *
 * 复刻 ClaudeAdapter 的 spawn 参数，发送与用户事故会话相同的 prompt：
 * 「你启动多个subagent, 探索这个项目是做什么的」，全量落盘每条 NDJSON 事件
 * （带相对毫秒时戳）到 scripts/_probe-subagent-stream.jsonl，stdout 打压缩摘要。
 *
 * 关键观察点：
 *   1. Task(run_in_background) 的 tool_result 是否立即返回、内容是什么；
 *   2. 主回合 result 与后台 subagent 转发事件（parent_tool_use_id）的先后；
 *   3. 后台 subagent 完成时是否有专门事件（notification / 队列注入）；
 *   4. result 之后再发一条追问，看后台完成如何被捎带交付。
 *
 * 用法：node scripts/probe-claude-subagents.mjs
 */
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';

const CWD = 'D:\\demo\\cyberslots';
const OUT = new URL('./_probe-subagent-stream.jsonl', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const log = createWriteStream(OUT, { flags: 'w' });
const t0 = Date.now();
const ts = () => Date.now() - t0;

const args = [
  '-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
  '--include-partial-messages', '--verbose',
  '--permission-prompt-tool', 'stdio',
  '--permission-mode', 'bypassPermissions',
  '--forward-subagent-text',
  '--model', 'minimax-m3[1M]',
];
console.log('[spawn] ccode', args.join(' '), '\n[cwd]', CWD, '\n[out]', OUT);
const child = spawn('ccode', args, { cwd: CWD, shell: true, stdio: ['pipe', 'pipe', 'pipe'] });
child.stderr.setEncoding('utf8');
child.stderr.on('data', (d) => process.stderr.write('[stderr] ' + d.slice(0, 300)));

function brief(o) {
  const parent = o.parent_tool_use_id ? ` parent=${String(o.parent_tool_use_id).slice(-6)}` : '';
  if (o.type === 'stream_event') {
    const e = o.event ?? {};
    if (e.type === 'content_block_delta') {
      const d = e.delta ?? {};
      const t = d.text ?? d.thinking ?? d.partial_json ?? '';
      return `stream ${e.type}/${d.type}${parent} ${JSON.stringify(String(t).slice(0, 60))}`;
    }
    return `stream ${e.type}${parent}`;
  }
  if (o.type === 'assistant' || o.type === 'user') {
    const blocks = Array.isArray(o.message?.content) ? o.message.content : [];
    const parts = blocks.map((b) => {
      if (b.type === 'tool_use') return `tool_use ${b.name}#${String(b.id).slice(-6)} ${JSON.stringify(b.input).slice(0, 120)}`;
      if (b.type === 'tool_result') return `tool_result#${String(b.tool_use_id).slice(-6)} err=${!!b.is_error} ${JSON.stringify(typeof b.content === 'string' ? b.content : JSON.stringify(b.content)).slice(0, 160)}`;
      if (b.type === 'text') return `text ${JSON.stringify(String(b.text).slice(0, 80))}`;
      if (b.type === 'thinking') return `thinking(${String(b.thinking ?? '').length}ch)`;
      return b.type;
    });
    return `${o.type}${parent} ${parts.join(' | ')}`;
  }
  if (o.type === 'result') return `RESULT subtype=${o.subtype} is_error=${o.is_error} num_turns=${o.num_turns} ${JSON.stringify(String(o.result ?? '').slice(0, 100))}`;
  if (o.type === 'system') return `system/${o.subtype}${parent} ${JSON.stringify(o).slice(0, 160)}`;
  if (o.type === 'control_request') return `control_request ${o.request?.subtype} tool=${o.request?.tool_name}`;
  return `${o.type} ${JSON.stringify(o).slice(0, 200)}`;
}

let resultCount = 0;

const startedTasks = new Set();
const notifiedTasks = new Set();
let allDone = false;

let buf = '';
child.stdout.setEncoding('utf8');
child.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    log.write(JSON.stringify({ t: ts(), ...o }) + '\n');
    // stream_event delta 太多，stdout 只打非 delta 与关键节点
    const isDelta = o.type === 'stream_event' && o.event?.type === 'content_block_delta';
    if (!isDelta) console.log(`[+${(ts() / 1000).toFixed(1).padStart(7)}s]`, brief(o));
    // 权限请求一律放行（bypassPermissions 下一般不会有，兜底）
    if (o.type === 'control_request' && o.request?.subtype === 'can_use_tool') {
      send({ type: 'control_response', response: { subtype: 'success', request_id: o.request_id, response: { behavior: 'allow', updatedInput: o.request.input } } });
    }
    if (o.type === 'system' && o.subtype === 'task_started' && o.task_id) startedTasks.add(o.task_id);
    if (o.type === 'system' && o.subtype === 'task_notification' && o.task_id) {
      notifiedTasks.add(o.task_id);
      console.log(`  >> 后台任务完成 ${notifiedTasks.size}/${startedTasks.size}`);
      // 全部完成后等 20s 收注入回合，然后退出
      if (startedTasks.size > 0 && notifiedTasks.size >= startedTasks.size && !allDone) {
        allDone = true;
        onAllDone();
      }
    }
    if (o.type === 'result') resultCount++;
  }
});

function send(obj) { child.stdin.write(JSON.stringify(obj) + '\n'); }
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function onAllDone() {
  console.log('\n===== 全部后台任务已有终态通知，再等 20s 收注入回合后退出 =====\n');
  await wait(20_000);
  console.log('[done] results=' + resultCount + ' killing');
  child.stdin.end();
  child.kill();
  process.exit(0);
}

// 主 prompt：与用户事故会话完全一致
send({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '你启动多个subagent, 探索这个项目是做什么的' }] } });

// 硬超时 12 分钟兜底
setTimeout(() => { console.log('[timeout] killing'); child.kill(); process.exit(2); }, 12 * 60_000);
